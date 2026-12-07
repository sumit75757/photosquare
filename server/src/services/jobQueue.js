import { v4 as uuidv4 } from 'uuid';
import { dbGet, dbSet, dbUpdate, logAudit } from './db.js';
import { ensureEventDriveFolders, uploadBufferToStorage } from './driveService.js';
import { generateCompressedPreview } from './imageService.js';
import { matchPhotoAgainstEventClients } from './faceService.js';

const CONCURRENCY = 3;
const MAX_RETRIES = 3;

const queue = [];
let activeWorkers = 0;

export function enqueuePhotoJob(jobPayload) {
  queue.push(jobPayload);
  pumpQueue();
}

export function getQueueStats() {
  return {
    queued: queue.length,
    activeWorkers,
  };
}

function pumpQueue() {
  while (activeWorkers < CONCURRENCY && queue.length > 0) {
    const job = queue.shift();
    activeWorkers++;
    processJob(job)
      .catch((err) => {
        console.error('[JobQueue] Unhandled error:', err);
      })
      .finally(() => {
        activeWorkers--;
        pumpQueue();
      });
  }
}

async function processJob(job) {
  const { photoId, eventId, originalName, mimeType, buffer, faceDescriptors = [], attempt = 1 } = job;

  try {
    await dbUpdate(`photos/${photoId}`, {
      status: 'processing',
      retryCount: attempt - 1,
      error: '',
    });

    const [event, studioSettings] = await Promise.all([
      dbGet(`events/${eventId}`),
      dbGet('studioSettings'),
    ]);

    if (!event) {
      throw new Error(`Event ${eventId} not found`);
    }

    const maxEdge = studioSettings?.previewMaxEdge || 1920;
    const targetKb = studioSettings?.previewTargetKb || 350;

    // 1. Compress preview with Sharp
    const { previewBuffer, width, height, sizeOriginal, sizePreview } =
      await generateCompressedPreview(buffer, { maxEdge, targetKb });

    // 2. Ensure /EventName_Date/originals & /previews folders
    const folders = await ensureEventDriveFolders(event.name, event.date);

    // 3. Upload original & compressed preview to Drive (or private local fallback)
    const [origUpload, prevUpload] = await Promise.all([
      uploadBufferToStorage({
        buffer,
        fileName: originalName,
        mimeType: mimeType || 'image/jpeg',
        folderId: folders.originalsId,
        mode: folders.mode,
      }),
      uploadBufferToStorage({
        buffer: previewBuffer,
        fileName: `preview_${originalName.replace(/\.[^.]+$/, '')}.jpg`,
        mimeType: 'image/jpeg',
        folderId: folders.previewsId,
        mode: folders.mode,
      }),
    ]);

    // 4. Face-match against registered event clients
    const matchedClients = await matchPhotoAgainstEventClients(eventId, faceDescriptors);

    // 5. Update Realtime Database mapping
    await dbUpdate(`photos/${photoId}`, {
      status: 'ready',
      driveOriginalId: origUpload.fileId,
      drivePreviewId: prevUpload.fileId,
      driveFolderPath: folders.folderPath,
      storageMode: folders.mode,
      previewUrl: `/api/photos/${photoId}/preview`,
      originalUrl: `/api/photos/${photoId}/download`,
      width,
      height,
      sizeOriginal,
      sizePreview,
      facesDetected: faceDescriptors.length,
      faceDescriptors,
      matchedClients,
      processedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error(`[JobQueue] Job failed for ${photoId} (attempt ${attempt}/${MAX_RETRIES}):`, err.message);

    if (attempt < MAX_RETRIES) {
      await dbUpdate(`photos/${photoId}`, {
        status: 'queued',
        retryCount: attempt,
        error: `Retrying (${attempt}/${MAX_RETRIES}): ${err.message}`,
      });
      setTimeout(() => {
        enqueuePhotoJob({ ...job, attempt: attempt + 1 });
      }, 1500 * attempt);
    } else {
      await dbUpdate(`photos/${photoId}`, {
        status: 'failed',
        retryCount: attempt,
        error: err.message || 'Processing failed after retries',
      });

      const alertId = uuidv4();
      await dbSet(`notifications/${alertId}`, {
        id: alertId,
        eventId,
        memberId: 'owner-1',
        channel: 'push',
        type: 'job_failure',
        message: `Photo "${originalName}" failed processing after ${MAX_RETRIES} attempts: ${err.message}`,
        status: 'sent',
        sentAt: new Date().toISOString(),
      });

      await logAudit({
        action: 'photo_processing_failed',
        targetType: 'photo',
        targetId: photoId,
        details: `${originalName}: ${err.message}`,
      });
    }
  }
}
