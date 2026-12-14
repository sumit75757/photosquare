import express from 'express';
import multer from 'multer';
import archiver from 'archiver';
import { v4 as uuidv4 } from 'uuid';
import {
  dbDelete,
  dbGet,
  dbSet,
  dbUpdate,
  isFirebaseConnected,
  logAudit,
  realtimeBus,
} from '../services/db.js';
import {
  createAndShareAlbumDriveFolder,
  deleteFileFromStorage,
  ensureEventDriveFolders,
  extractDriveFolderIdFromUrl,
  getFileBufferFromStorage,
  isDriveConnected,
  listDriveFolderImages,
  uploadBufferToStorage,
} from '../services/driveService.js';
import { applyWatermark } from '../services/imageService.js';
import { enqueuePhotoJob, getQueueStats } from '../services/jobQueue.js';
import {
  distanceToConfidence,
  euclideanDistance,
  matchClientAgainstEventPhotos,
} from '../services/faceService.js';
import { dispatchEventReminder } from '../services/schedulerService.js';
import { requireRole, resolveAdminContext } from '../middleware/rbac.js';

const router = express.Router();
router.use(resolveAdminContext);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024, files: 100 },
});

function sanitizePhotoForAdmin(photo) {
  if (!photo) return null;
  const { faceDescriptors, ...safe } = photo;
  return {
    ...safe,
    hasFaceEmbeddings: Array.isArray(faceDescriptors) && faceDescriptors.length > 0,
  };
}

function sanitizePhotoForClient(photo, clientId) {
  if (!photo) return null;
  const match = photo.matchedClients?.[clientId];
  return {
    id: photo.id,
    eventId: photo.eventId,
    albumId: photo.albumId || '',
    originalName: photo.originalName,
    previewUrl: `/api/photos/${photo.id}/preview`,
    downloadUrl: `/api/photos/${photo.id}/download`,
    width: photo.width,
    height: photo.height,
    sizePreview: photo.sizePreview,
    sizeOriginal: photo.sizeOriginal,
    isFeatured: Boolean(photo.isFeatured),
    isPublicEventPhoto: Boolean(photo.isPublicEventPhoto),
    matchConfidence: match?.confidence ?? null,
    matchStatus: match?.status ?? (photo.isPublicEventPhoto ? 'event_wide' : null),
    createdAt: photo.createdAt,
  };
}

function generateEventCode(name = 'EVT') {
  const prefix = name
    .replace(/[^a-zA-Z0-9]/g, '')
    .toUpperCase()
    .slice(0, 4)
    .padEnd(3, 'X');
  const num = Math.floor(1000 + Math.random() * 9000);
  return `${prefix}-${num}`;
}

/* ── Health & Realtime Stream ─────────────────────────────────────────────── */

router.get('/health', (_req, res) => {
  res.json({
    ok: true,
    firebaseConnected: isFirebaseConnected(),
    driveConnected: isDriveConnected(),
    queue: getQueueStats(),
    timestamp: new Date().toISOString(),
  });
});

router.get('/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const onChange = (payload) => {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  realtimeBus.on('change', onChange);
  const keepAlive = setInterval(() => res.write(': ping\n\n'), 25000);

  req.on('close', () => {
    clearInterval(keepAlive);
    realtimeBus.off('change', onChange);
  });
});

/* ── Studio Branding & Settings ───────────────────────────────────────────── */

router.get('/studio', async (_req, res, next) => {
  try {
    const settings = (await dbGet('studioSettings')) || {};
    res.json(settings);
  } catch (err) {
    next(err);
  }
});

router.put('/studio', requireRole('owner'), async (req, res, next) => {
  try {
    const allowed = [
      'name',
      'tagline',
      'logoUrl',
      'coverPhotoUrl',
      'primaryColor',
      'accentColor',
      'watermarkText',
      'previewMaxEdge',
      'previewTargetKb',
      'retentionDays',
    ];
    const patch = {};
    for (const key of allowed) {
      if (req.body[key] !== undefined) patch[key] = req.body[key];
    }
    const updated = await dbUpdate('studioSettings', patch);
    await logAudit({
      actorId: req.adminActor.id,
      actorName: req.adminActor.name,
      action: 'studio_settings_updated',
      targetType: 'studioSettings',
      details: Object.keys(patch).join(', '),
    });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

/* ── Team & RBAC Management ───────────────────────────────────────────────── */

router.get('/team', requireRole('viewer'), async (_req, res, next) => {
  try {
    const team = (await dbGet('team')) || {};
    res.json(Object.values(team).filter((m) => m && m.status !== 'removed'));
  } catch (err) {
    next(err);
  }
});

router.post('/team', requireRole('owner'), async (req, res, next) => {
  try {
    const { name, email, phone, role = 'editor' } = req.body;
    if (!name || !email) {
      return res.status(400).json({ error: 'Name and email are required.' });
    }
    if (!['owner', 'editor', 'viewer'].includes(role)) {
      return res.status(400).json({ error: 'Role must be owner, editor, or viewer.' });
    }
    const id = uuidv4();
    const member = {
      id,
      name: String(name).trim(),
      email: String(email).trim(),
      phone: String(phone || '').trim(),
      role,
      status: 'active',
      createdAt: new Date().toISOString(),
    };
    await dbSet(`team/${id}`, member);
    await logAudit({
      actorId: req.adminActor.id,
      actorName: req.adminActor.name,
      action: 'team_member_invited',
      targetType: 'team',
      targetId: id,
      details: `${member.name} (${member.role})`,
    });
    res.status(201).json(member);
  } catch (err) {
    next(err);
  }
});

router.patch('/team/:id', requireRole('owner'), async (req, res, next) => {
  try {
    const existing = await dbGet(`team/${req.params.id}`);
    if (!existing) return res.status(404).json({ error: 'Team member not found.' });

    const patch = {};
    if (req.body.role && ['owner', 'editor', 'viewer'].includes(req.body.role)) {
      patch.role = req.body.role;
    }
    if (req.body.name !== undefined) patch.name = req.body.name;
    if (req.body.phone !== undefined) patch.phone = req.body.phone;
    if (req.body.email !== undefined) patch.email = req.body.email;

    const updated = await dbUpdate(`team/${req.params.id}`, patch);
    await logAudit({
      actorId: req.adminActor.id,
      actorName: req.adminActor.name,
      action: 'team_member_updated',
      targetType: 'team',
      targetId: req.params.id,
      details: JSON.stringify(patch),
    });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

router.delete('/team/:id', requireRole('owner'), async (req, res, next) => {
  try {
    if (req.params.id === req.adminActor.id) {
      return res.status(400).json({ error: 'You cannot remove yourself.' });
    }
    const existing = await dbGet(`team/${req.params.id}`);
    if (!existing) return res.status(404).json({ error: 'Team member not found.' });

    await dbUpdate(`team/${req.params.id}`, { status: 'removed' });
    await logAudit({
      actorId: req.adminActor.id,
      actorName: req.adminActor.name,
      action: 'team_member_removed',
      targetType: 'team',
      targetId: req.params.id,
      details: existing.name,
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/* ── Audit Logs & Notifications ───────────────────────────────────────────── */

router.get('/audit-logs', requireRole('viewer'), async (_req, res, next) => {
  try {
    const logs = Object.values((await dbGet('auditLogs')) || {}).sort((a, b) =>
      (b.timestamp || '').localeCompare(a.timestamp || '')
    );
    res.json(logs.slice(0, 150));
  } catch (err) {
    next(err);
  }
});

router.get('/notifications', requireRole('viewer'), async (_req, res, next) => {
  try {
    const list = Object.values((await dbGet('notifications')) || {}).sort((a, b) =>
      (b.sentAt || '').localeCompare(a.sentAt || '')
    );
    res.json(list.slice(0, 100));
  } catch (err) {
    next(err);
  }
});

/* ── Events & Shoots ──────────────────────────────────────────────────────── */

router.get('/events', requireRole('viewer'), async (_req, res, next) => {
  try {
    const [eventsMap, photosMap] = await Promise.all([dbGet('events'), dbGet('photos')]);
    const photos = Object.values(photosMap || {});
    const events = Object.values(eventsMap || {})
      .filter(Boolean)
      .map((ev) => {
        const evPhotos = photos.filter((p) => p && p.eventId === ev.id);
        return {
          ...ev,
          photoCount: evPhotos.length,
          readyCount: evPhotos.filter((p) => p.status === 'ready').length,
          pendingReviewCount: evPhotos.filter((p) =>
            Object.values(p.matchedClients || {}).some(
              (m) => m.status === 'pending_review' || m.flaggedByClient
            )
          ).length,
        };
      })
      .sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    res.json(events);
  } catch (err) {
    next(err);
  }
});

router.post('/events', requireRole('editor'), async (req, res, next) => {
  try {
    const { name, date, time, location, clientName, clientPhone, clientEmail, assignments = [] } =
      req.body;
    if (!name || !date) {
      return res.status(400).json({ error: 'Event name and date are required.' });
    }
    const studioSettings = (await dbGet('studioSettings')) || {};
    const retentionDays = studioSettings.retentionDays || 180;
    const eventDateMs = new Date(`${date}T${time || '09:00'}:00`).getTime() || Date.now();
    const retentionExpiresAt = new Date(
      eventDateMs + retentionDays * 24 * 60 * 60 * 1000
    ).toISOString();

    const id = uuidv4();
    const event = {
      id,
      name: String(name).trim(),
      date,
      time: time || '10:00',
      location: location || '',
      clientName: clientName || '',
      clientPhone: clientPhone || '',
      clientEmail: clientEmail || '',
      eventCode: generateEventCode(name),
      published: false,
      releasedForDownload: false,
      archived: false,
      assignments,
      reminder48hSent: false,
      reminder2hSent: false,
      retentionExpiresAt,
      createdAt: new Date().toISOString(),
    };

    await dbSet(`events/${id}`, event);
    await logAudit({
      actorId: req.adminActor.id,
      actorName: req.adminActor.name,
      action: 'event_created',
      targetType: 'event',
      targetId: id,
      details: `${event.name} (${event.date})`,
    });
    res.status(201).json(event);
  } catch (err) {
    next(err);
  }
});

router.patch('/events/:id', requireRole('editor'), async (req, res, next) => {
  try {
    const existing = await dbGet(`events/${req.params.id}`);
    if (!existing) return res.status(404).json({ error: 'Event not found.' });

    const allowed = [
      'name',
      'date',
      'time',
      'location',
      'clientName',
      'clientPhone',
      'clientEmail',
      'published',
      'releasedForDownload',
      'archived',
      'assignments',
      'retentionExpiresAt',
    ];
    const patch = {};
    for (const key of allowed) {
      if (req.body[key] !== undefined) patch[key] = req.body[key];
    }

    const updated = await dbUpdate(`events/${req.params.id}`, patch);
    await logAudit({
      actorId: req.adminActor.id,
      actorName: req.adminActor.name,
      action: 'event_updated',
      targetType: 'event',
      targetId: req.params.id,
      details: Object.keys(patch).join(', '),
    });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

router.delete('/events/:id', requireRole('owner'), async (req, res, next) => {
  try {
    const existing = await dbGet(`events/${req.params.id}`);
    if (!existing) return res.status(404).json({ error: 'Event not found.' });

    await dbDelete(`events/${req.params.id}`);
    await logAudit({
      actorId: req.adminActor.id,
      actorName: req.adminActor.name,
      action: 'event_deleted',
      targetType: 'event',
      targetId: req.params.id,
      details: existing.name,
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

router.post('/events/:id/remind', requireRole('editor'), async (req, res, next) => {
  try {
    const event = await dbGet(`events/${req.params.id}`);
    if (!event) return res.status(404).json({ error: 'Event not found.' });
    const type = req.body.type === '2h' ? '2h' : '48h';
    const sent = await dispatchEventReminder(event, type);
    res.json({ ok: true, sentCount: sent.length, records: sent });
  } catch (err) {
    next(err);
  }
});

/* ── Albums & Google Drive Shareable Links ────────────────────────────────── */

async function syncAlbumFromDrive(album, actorId = 'system') {
  if (!album?.driveFolderId) {
    return { imported: 0, totalFound: 0, error: '' };
  }
  const files = await listDriveFolderImages(album.driveFolderId);
  const existingPhotos = Object.values((await dbGet('photos')) || {});
  const existingDriveIds = new Set(
    existingPhotos
      .filter((p) => p && p.eventId === album.eventId)
      .map((p) => p.driveOriginalId)
  );

  let imported = 0;
  const batchUpdates = {};
  const now = new Date().toISOString();

  for (const file of files) {
    const driveRef = `drive-public:${file.id}`;
    if (existingDriveIds.has(driveRef)) continue;

    const photoId = uuidv4();
    batchUpdates[photoId] = {
      id: photoId,
      eventId: album.eventId,
      albumId: album.id,
      originalName: file.name || `drive_${file.id}.jpg`,
      status: 'ready',
      retryCount: 0,
      error: '',
      driveOriginalId: driveRef,
      drivePreviewId: driveRef,
      driveFolderPath: album.driveShareUrl || `/${album.name}`,
      storageMode: 'drive_link',
      previewUrl: `/api/photos/${photoId}/preview`,
      originalUrl: `/api/photos/${photoId}/download`,
      sizeOriginal: Number(file.size || 0),
      sizePreview: Number(file.size || 0),
      facesDetected: 0,
      faceDescriptors: [],
      matchedClients: {},
      isPublicEventPhoto: false,
      isFeatured: false,
      uploadedBy: actorId,
      createdAt: now,
    };
    imported++;
  }

  if (imported > 0) {
    await dbUpdate('photos', batchUpdates);
  }

  return { imported, totalFound: files.length, error: '' };
}

router.get('/events/:eventId/albums', requireRole('viewer'), async (req, res, next) => {
  try {
    const albumsMap = (await dbGet('albums')) || {};
    const albums = Object.values(albumsMap)
      .filter((a) => a && a.eventId === req.params.eventId)
      .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
    res.json(albums);
  } catch (err) {
    next(err);
  }
});

router.post('/events/:eventId/albums', requireRole('editor'), async (req, res, next) => {
  try {
    const event = await dbGet(`events/${req.params.eventId}`);
    if (!event) return res.status(404).json({ error: 'Event not found.' });

    const {
      name,
      description = '',
      driveShareUrl = '',
      generateDriveLink = false,
      allowClientDriveLink = false,
    } = req.body;

    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: 'Album name is required.' });
    }

    let finalShareUrl = String(driveShareUrl || '').trim();
    let finalFolderId = extractDriveFolderIdFromUrl(finalShareUrl);
    let driveNote = '';

    if (generateDriveLink && !finalShareUrl) {
      const shareResult = await createAndShareAlbumDriveFolder(
        event.name,
        event.date,
        String(name).trim()
      );
      finalFolderId = shareResult.driveFolderId;
      finalShareUrl = shareResult.driveShareUrl;
      driveNote = shareResult.note || '';
    }

    const id = uuidv4();
    const album = {
      id,
      eventId: event.id,
      name: String(name).trim(),
      description: String(description || '').trim(),
      driveFolderId: finalFolderId,
      driveShareUrl: finalShareUrl,
      allowClientDriveLink: Boolean(allowClientDriveLink),
      createdAt: new Date().toISOString(),
    };

    await dbSet(`albums/${id}`, album);

    let syncResult = { imported: 0, totalFound: 0 };
    if (album.driveFolderId) {
      try {
        syncResult = await syncAlbumFromDrive(album, req.adminActor.id);
      } catch (syncErr) {
        driveNote = syncErr.message;
      }
    }

    await logAudit({
      actorId: req.adminActor.id,
      actorName: req.adminActor.name,
      action: 'album_created',
      targetType: 'album',
      targetId: id,
      details: `${album.name}${album.driveShareUrl ? ` (imported ${syncResult.imported} from Drive)` : ''}`,
    });

    res.status(201).json({ ...album, note: driveNote, syncResult });
  } catch (err) {
    next(err);
  }
});

router.patch('/albums/:id', requireRole('editor'), async (req, res, next) => {
  try {
    const existing = await dbGet(`albums/${req.params.id}`);
    if (!existing) return res.status(404).json({ error: 'Album not found.' });

    const patch = {};
    if (req.body.name !== undefined) patch.name = String(req.body.name).trim();
    if (req.body.description !== undefined) patch.description = String(req.body.description).trim();
    if (req.body.allowClientDriveLink !== undefined) {
      patch.allowClientDriveLink = Boolean(req.body.allowClientDriveLink);
    }
    if (req.body.driveShareUrl !== undefined) {
      patch.driveShareUrl = String(req.body.driveShareUrl).trim();
      patch.driveFolderId = extractDriveFolderIdFromUrl(patch.driveShareUrl);
    }

    if (req.body.generateDriveLink) {
      const event = await dbGet(`events/${existing.eventId}`);
      if (event) {
        const shareResult = await createAndShareAlbumDriveFolder(
          event.name,
          event.date,
          patch.name || existing.name
        );
        if (shareResult.driveShareUrl) {
          patch.driveFolderId = shareResult.driveFolderId;
          patch.driveShareUrl = shareResult.driveShareUrl;
        }
      }
    }

    const updated = await dbUpdate(`albums/${req.params.id}`, patch);
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

router.post('/albums/:id/sync', requireRole('editor'), async (req, res, next) => {
  try {
    const album = await dbGet(`albums/${req.params.id}`);
    if (!album) return res.status(404).json({ error: 'Album not found.' });
    if (!album.driveFolderId) {
      return res.status(400).json({ error: 'This album does not have a Google Drive folder link.' });
    }
    const result = await syncAlbumFromDrive(album, req.adminActor.id);
    await logAudit({
      actorId: req.adminActor.id,
      actorName: req.adminActor.name,
      action: 'album_drive_synced',
      targetType: 'album',
      targetId: album.id,
      details: `Imported ${result.imported} of ${result.totalFound} Drive image(s)`,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    next(err);
  }
});

router.delete('/albums/:id', requireRole('editor'), async (req, res, next) => {
  try {
    const existing = await dbGet(`albums/${req.params.id}`);
    if (!existing) return res.status(404).json({ error: 'Album not found.' });
    await dbDelete(`albums/${req.params.id}`);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/* ── Bulk Upload & Background Job Processing ──────────────────────────────── */

router.post('/upload', requireRole('editor'), upload.array('files', 100), async (req, res, next) => {
  try {
    const { eventId, albumId = '' } = req.body;
    if (!eventId) {
      return res.status(400).json({ error: 'eventId is required.' });
    }
    const event = await dbGet(`events/${eventId}`);
    if (!event) {
      return res.status(404).json({ error: 'Event not found.' });
    }
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ error: 'No files uploaded.' });
    }

    let descriptorsByIndex = {};
    if (req.body.faceDescriptorsJson) {
      try {
        descriptorsByIndex = JSON.parse(req.body.faceDescriptorsJson);
      } catch {
        descriptorsByIndex = {};
      }
    }

    const queuedPhotos = [];
    for (let i = 0; i < req.files.length; i++) {
      const file = req.files[i];
      const photoId = uuidv4();
      const faceDescriptors = Array.isArray(descriptorsByIndex[i])
        ? descriptorsByIndex[i]
        : [];

      const initialRecord = {
        id: photoId,
        eventId,
        albumId: albumId || '',
        originalName: file.originalname,
        status: 'queued',
        retryCount: 0,
        error: '',
        sizeOriginal: file.size,
        sizePreview: 0,
        facesDetected: faceDescriptors.length,
        matchedClients: {},
        isPublicEventPhoto: false,
        isFeatured: false,
        uploadedBy: req.adminActor.id,
        createdAt: new Date().toISOString(),
      };

      await dbSet(`photos/${photoId}`, initialRecord);
      enqueuePhotoJob({
        photoId,
        eventId,
        originalName: file.originalname,
        mimeType: file.mimetype,
        buffer: file.buffer,
        faceDescriptors,
      });
      queuedPhotos.push(sanitizePhotoForAdmin(initialRecord));
    }

    await logAudit({
      actorId: req.adminActor.id,
      actorName: req.adminActor.name,
      action: 'photos_uploaded',
      targetType: 'event',
      targetId: eventId,
      details: `${req.files.length} photo(s) queued for ${event.name}`,
    });

    res.status(202).json({
      ok: true,
      queued: queuedPhotos.length,
      photos: queuedPhotos,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/photos/register', requireRole('editor'), async (req, res, next) => {
  try {
    const { eventId, albumId = '', items = [] } = req.body;
    if (!eventId || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'eventId and items are required.' });
    }
    const batch = {};
    const now = new Date().toISOString();
    for (const item of items) {
      const photoId = uuidv4();
      const faceDescriptors = Array.isArray(item.faceDescriptors) ? item.faceDescriptors : [];
      batch[photoId] = {
        id: photoId,
        eventId,
        albumId: albumId || '',
        originalName: item.originalName || 'photo.jpg',
        status: 'ready',
        driveOriginalId: item.driveOriginalId,
        drivePreviewId: item.drivePreviewId || item.driveOriginalId,
        driveFolderPath: item.driveFolderPath || '',
        storageMode: 'drive_direct',
        previewUrl: `/api/photos/${photoId}/preview`,
        originalUrl: `/api/photos/${photoId}/download`,
        sizeOriginal: Number(item.sizeOriginal || 0),
        sizePreview: Number(item.sizePreview || 0),
        facesDetected: faceDescriptors.length,
        faceDescriptors,
        matchedClients: {},
        isPublicEventPhoto: false,
        isFeatured: false,
        uploadedBy: req.adminActor.id,
        createdAt: now,
      };
    }
    await dbUpdate('photos', batch);
    await logAudit({
      actorId: req.adminActor.id,
      actorName: req.adminActor.name,
      action: 'photos_uploaded',
      targetType: 'event',
      targetId: eventId,
      details: `${items.length} photo(s) uploaded to Drive`,
    });
    res.status(201).json({ ok: true, count: items.length });
  } catch (err) {
    next(err);
  }
});

router.post(
  '/photos/upload-compressed',
  requireRole('editor'),
  upload.array('files', 20),
  async (req, res, next) => {
    try {
      const { eventId, albumId = '' } = req.body;
      if (!eventId || !req.files || req.files.length === 0) {
        return res.status(400).json({ error: 'eventId and compressed files are required.' });
      }
      const event = await dbGet(`events/${eventId}`);
      if (!event) return res.status(404).json({ error: 'Event not found.' });

      let descriptorsByIndex = {};
      if (req.body.faceDescriptorsJson) {
        try {
          descriptorsByIndex = JSON.parse(req.body.faceDescriptorsJson);
        } catch {
          descriptorsByIndex = {};
        }
      }

      const folders = await ensureEventDriveFolders(event.name, event.date);
      const batch = {};
      const now = new Date().toISOString();

      await Promise.all(
        req.files.map(async (file, i) => {
          const photoId = uuidv4();
          const faceDescriptors = Array.isArray(descriptorsByIndex[i])
            ? descriptorsByIndex[i]
            : [];
          const up = await uploadBufferToStorage({
            buffer: file.buffer,
            fileName: file.originalname,
            mimeType: file.mimetype || 'image/jpeg',
            folderId: folders.previewsId,
            mode: folders.mode,
          });
          batch[photoId] = {
            id: photoId,
            eventId,
            albumId: albumId || '',
            originalName: file.originalname,
            status: 'ready',
            driveOriginalId: up.fileId,
            drivePreviewId: up.fileId,
            driveFolderPath: folders.folderPath,
            storageMode: folders.mode,
            previewUrl: `/api/photos/${photoId}/preview`,
            originalUrl: `/api/photos/${photoId}/download`,
            sizeOriginal: file.size,
            sizePreview: file.size,
            facesDetected: faceDescriptors.length,
            faceDescriptors,
            matchedClients: {},
            isPublicEventPhoto: false,
            isFeatured: false,
            uploadedBy: req.adminActor.id,
            createdAt: now,
          };
        })
      );

      await dbUpdate('photos', batch);
      res.status(201).json({ ok: true, count: req.files.length });
    } catch (err) {
      next(err);
    }
  }
);

/* ── Admin Photo Management & Face Match Review ───────────────────────────── */

router.get('/events/:eventId/photos', requireRole('viewer'), async (req, res, next) => {
  try {
    const [photosMap, clientsMap] = await Promise.all([dbGet('photos'), dbGet('clients')]);
    const photos = Object.values(photosMap || {})
      .filter((p) => p && p.eventId === req.params.eventId)
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
      .map(sanitizePhotoForAdmin);

    const clients = Object.values(clientsMap || {})
      .filter((c) => c && c.eventId === req.params.eventId)
      .map(({ faceDescriptor, ...safe }) => safe);

    res.json({ photos, clients });
  } catch (err) {
    next(err);
  }
});

router.patch('/photos/:id/matches', requireRole('editor'), async (req, res, next) => {
  try {
    const photo = await dbGet(`photos/${req.params.id}`);
    if (!photo) return res.status(404).json({ error: 'Photo not found.' });

    const { clientId, action, isFeatured, isPublicEventPhoto } = req.body;
    const patch = {};

    if (typeof isFeatured === 'boolean') patch.isFeatured = isFeatured;
    if (typeof isPublicEventPhoto === 'boolean') patch.isPublicEventPhoto = isPublicEventPhoto;

    if (clientId && action) {
      const clients = (await dbGet('clients')) || {};
      const client = clients[clientId];
      const matchedClients = { ...(photo.matchedClients || {}) };

      if (action === 'approve' || action === 'add') {
        matchedClients[clientId] = {
          clientId,
          clientName: client?.name || matchedClients[clientId]?.clientName || 'Client',
          confidence: matchedClients[clientId]?.confidence ?? 100,
          status: 'approved',
          flaggedByClient: false,
          flagReason: '',
          updatedAt: new Date().toISOString(),
        };
      } else if (action === 'reject' || action === 'remove') {
        matchedClients[clientId] = {
          ...(matchedClients[clientId] || { clientId, clientName: client?.name || 'Client' }),
          status: 'rejected',
          flaggedByClient: false,
          updatedAt: new Date().toISOString(),
        };
      }
      patch.matchedClients = matchedClients;
    }

    const updated = await dbUpdate(`photos/${req.params.id}`, patch);
    await logAudit({
      actorId: req.adminActor.id,
      actorName: req.adminActor.name,
      action: 'photo_match_updated',
      targetType: 'photo',
      targetId: req.params.id,
      details: `${action || 'settings'} ${clientId || ''}`.trim(),
    });
    res.json(sanitizePhotoForAdmin(updated));
  } catch (err) {
    next(err);
  }
});

router.delete('/photos/:id', requireRole('editor'), async (req, res, next) => {
  try {
    const photo = await dbGet(`photos/${req.params.id}`);
    if (!photo) return res.status(404).json({ error: 'Photo not found.' });

    await Promise.all([
      deleteFileFromStorage(photo.driveOriginalId),
      deleteFileFromStorage(photo.drivePreviewId),
    ]);
    await dbDelete(`photos/${req.params.id}`);

    await logAudit({
      actorId: req.adminActor.id,
      actorName: req.adminActor.name,
      action: 'photo_deleted',
      targetType: 'photo',
      targetId: req.params.id,
      details: photo.originalName,
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/* ── Protected Preview (Watermarked) & Original Download ────────────────────── */

router.get('/photos/:id/preview', async (req, res, next) => {
  try {
    const photo = await dbGet(`photos/${req.params.id}`);
    if (!photo || photo.status !== 'ready') {
      return res.status(404).json({ error: 'Preview not ready.' });
    }
    const event = await dbGet(`events/${photo.eventId}`);
    const isAdminPreview = req.query.admin === '1' || req.header('x-admin-preview') === '1';
    if (!isAdminPreview && (!event?.published || event?.archived)) {
      return res.status(403).json({ error: 'Gallery is not currently live.' });
    }

    const previewBuffer = await getFileBufferFromStorage(photo.drivePreviewId, { preview: true });
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'no-store');
    res.send(previewBuffer);
  } catch (err) {
    next(err);
  }
});

router.get('/photos/:id/download', async (req, res, next) => {
  try {
    const photo = await dbGet(`photos/${req.params.id}`);
    if (!photo || photo.status !== 'ready') {
      return res.status(404).json({ error: 'Photo not ready.' });
    }
    const event = await dbGet(`events/${photo.eventId}`);
    const isAdmin = req.query.admin === '1' || req.header('x-admin-preview') === '1';

    if (!isAdmin && (!event?.published || !event?.releasedForDownload)) {
      return res.status(403).json({
        error: 'Full-resolution unwatermarked downloads have not been released yet.',
      });
    }

    const origBuffer = await getFileBufferFromStorage(photo.driveOriginalId);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${encodeURIComponent(photo.originalName || 'photo.jpg')}"`
    );
    res.send(origBuffer);
  } catch (err) {
    next(err);
  }
});

router.post('/events/:eventId/download-zip', async (req, res, next) => {
  try {
    const event = await dbGet(`events/${req.params.eventId}`);
    if (!event) return res.status(404).json({ error: 'Event not found.' });

    const isAdmin = req.body.admin === true;
    if (!isAdmin && (!event.published || !event.releasedForDownload)) {
      return res.status(403).json({
        error: 'Full-resolution downloads have not been released for this gallery yet.',
      });
    }

    const { photoIds = [], clientId, albumId } = req.body;
    const photosMap = (await dbGet('photos')) || {};
    let selected = Object.values(photosMap).filter(
      (p) => p && p.eventId === event.id && p.status === 'ready'
    );

    if (Array.isArray(photoIds) && photoIds.length > 0) {
      const idSet = new Set(photoIds);
      selected = selected.filter((p) => idSet.has(p.id));
    } else if (albumId) {
      selected = selected.filter((p) => p.albumId === albumId);
    } else if (clientId) {
      selected = selected.filter((p) => {
        const m = p.matchedClients?.[clientId];
        return p.isPublicEventPhoto || m?.status === 'auto' || m?.status === 'approved';
      });
    }

    if (selected.length === 0) {
      return res.status(400).json({ error: 'No downloadable photos selected.' });
    }

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${encodeURIComponent(event.name.replace(/\s+/g, '_'))}_photos.zip"`
    );

    const archive = archiver('zip', { zlib: { level: 5 } });
    archive.on('error', (err) => next(err));
    archive.pipe(res);

    for (const photo of selected) {
      const buf = await getFileBufferFromStorage(photo.driveOriginalId);
      archive.append(buf, { name: photo.originalName || `${photo.id}.jpg` });
    }

    await archive.finalize();
  } catch (err) {
    next(err);
  }
});

/* ── Client Auth, Selfie Face Registration, Gallery, Favorites & Flagging ─── */

router.post('/clients/auth', async (req, res, next) => {
  try {
    const { eventCode, phone, email, name, faceDescriptor } = req.body;
    if (!eventCode) {
      return res.status(400).json({ error: 'Event code is required.' });
    }

    const eventsMap = (await dbGet('events')) || {};
    const event = Object.values(eventsMap).find(
      (e) => e && e.eventCode?.toUpperCase() === String(eventCode).trim().toUpperCase()
    );

    if (!event) {
      return res.status(404).json({ error: 'Invalid event code.' });
    }
    if (!event.published || event.archived) {
      return res.status(403).json({ error: 'This gallery is not published yet.' });
    }

    const clientsMap = (await dbGet('clients')) || {};
    const normalizedPhone = String(phone || '').trim();
    const normalizedEmail = String(email || '').trim().toLowerCase();

    let client = Object.values(clientsMap).find(
      (c) =>
        c &&
        c.eventId === event.id &&
        ((normalizedPhone && c.phone === normalizedPhone) ||
          (normalizedEmail && c.email?.toLowerCase() === normalizedEmail))
    );

    if (!client) {
      const clientId = uuidv4();
      client = {
        id: clientId,
        eventId: event.id,
        name: String(name || 'Guest').trim(),
        phone: normalizedPhone,
        email: normalizedEmail,
        faceDescriptor: Array.isArray(faceDescriptor) ? faceDescriptor : [],
        createdAt: new Date().toISOString(),
      };
      await dbSet(`clients/${clientId}`, client);
    } else if (Array.isArray(faceDescriptor) && faceDescriptor.length > 0) {
      client = await dbUpdate(`clients/${client.id}`, {
        name: name ? String(name).trim() : client.name,
        faceDescriptor,
      });
    }

    let matchSummary = { autoCount: 0, reviewCount: 0 };
    if (Array.isArray(client.faceDescriptor) && client.faceDescriptor.length > 0) {
      matchSummary = await matchClientAgainstEventPhotos(client);
    }

    const { faceDescriptor: _omit, ...safeClient } = client;
    res.json({
      client: safeClient,
      event: {
        id: event.id,
        name: event.name,
        date: event.date,
        location: event.location,
        releasedForDownload: event.releasedForDownload,
      },
      matchSummary,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/clients/:clientId/gallery', async (req, res, next) => {
  try {
    const client = await dbGet(`clients/${req.params.clientId}`);
    if (!client) return res.status(404).json({ error: 'Client not found.' });

    const [event, studioSettings, photosMap, favMap, albumsMap] = await Promise.all([
      dbGet(`events/${client.eventId}`),
      dbGet('studioSettings'),
      dbGet('photos'),
      dbGet(`favorites/${client.eventId}/${client.id}`),
      dbGet('albums'),
    ]);

    if (!event || !event.published || event.archived) {
      return res.status(403).json({ error: 'This gallery is not currently live.' });
    }

    const allEventPhotos = Object.values(photosMap || {}).filter(
      (p) => p && p.eventId === event.id && p.status === 'ready'
    );

    const visiblePhotos = allEventPhotos
      .filter((p) => {
        if (p.isPublicEventPhoto) return true;
        const m = p.matchedClients?.[client.id];
        return m && !m.flaggedByClient && (m.status === 'auto' || m.status === 'approved');
      })
      .sort((a, b) => {
        if (a.isFeatured !== b.isFeatured) return a.isFeatured ? -1 : 1;
        return (b.createdAt || '').localeCompare(a.createdAt || '');
      })
      .map((p) => sanitizePhotoForClient(p, client.id));

    const pendingReviewCount = allEventPhotos.filter(
      (p) => p.matchedClients?.[client.id]?.status === 'pending_review'
    ).length;

    const eventAlbums = Object.values(albumsMap || {})
      .filter((a) => a && a.eventId === event.id)
      .map((a) => ({
        id: a.id,
        name: a.name,
        description: a.description || '',
        driveShareUrl:
          event.releasedForDownload || a.allowClientDriveLink ? a.driveShareUrl || '' : '',
      }));

    res.json({
      studio: studioSettings || {},
      event: {
        id: event.id,
        name: event.name,
        date: event.date,
        location: event.location,
        releasedForDownload: Boolean(event.releasedForDownload),
      },
      albums: eventAlbums,
      photos: visiblePhotos,
      favorites: favMap || {},
      pendingReviewCount,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/photos/:id/flag', async (req, res, next) => {
  try {
    const { clientId, reason = 'Not me' } = req.body;
    if (!clientId) return res.status(400).json({ error: 'clientId is required.' });

    const photo = await dbGet(`photos/${req.params.id}`);
    if (!photo) return res.status(404).json({ error: 'Photo not found.' });

    const matchedClients = { ...(photo.matchedClients || {}) };
    if (matchedClients[clientId]) {
      matchedClients[clientId] = {
        ...matchedClients[clientId],
        flaggedByClient: true,
        flagReason: reason,
        status: 'pending_review',
        updatedAt: new Date().toISOString(),
      };
      await dbUpdate(`photos/${req.params.id}`, { matchedClients });
    }

    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

router.post('/favorites/toggle', async (req, res, next) => {
  try {
    const { eventId, clientId, photoId } = req.body;
    if (!eventId || !clientId || !photoId) {
      return res.status(400).json({ error: 'eventId, clientId, and photoId are required.' });
    }
    const pathKey = `favorites/${eventId}/${clientId}/${photoId}`;
    const existing = await dbGet(pathKey);
    if (existing) {
      await dbDelete(pathKey);
      return res.json({ favorited: false });
    }
    await dbSet(pathKey, true);
    res.json({ favorited: true });
  } catch (err) {
    next(err);
  }
});

/* ── Public Standalone Album Gallery (No Input Fields Required) ───────────── */

router.get('/public/albums/:albumId', async (req, res, next) => {
  try {
    const album = await dbGet(`albums/${req.params.albumId}`);
    if (!album) return res.status(404).json({ error: 'Album not found.' });

    const [event, studioSettings, photosMap] = await Promise.all([
      dbGet(`events/${album.eventId}`),
      dbGet('studioSettings'),
      dbGet('photos'),
    ]);

    if (!event || !event.published || event.archived) {
      return res.status(403).json({ error: 'This gallery is not published yet.' });
    }

    const allEventPhotos = Object.values(photosMap || {}).filter(
      (p) => p && p.eventId === event.id && p.status === 'ready'
    );
    const albumPhotos = allEventPhotos
      .filter((p) => p.albumId === album.id)
      .sort((a, b) => {
        if (a.isFeatured !== b.isFeatured) return a.isFeatured ? -1 : 1;
        return (b.createdAt || '').localeCompare(a.createdAt || '');
      })
      .map((p) => sanitizePhotoForClient(p, null));

    res.json({
      studio: studioSettings || {},
      event: {
        id: event.id,
        name: event.name,
        date: event.date,
        location: event.location,
        releasedForDownload: Boolean(event.releasedForDownload),
      },
      album: {
        id: album.id,
        name: album.name,
        description: album.description || '',
        driveShareUrl:
          event.releasedForDownload || album.allowClientDriveLink ? album.driveShareUrl || '' : '',
      },
      photos: albumPhotos,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/public/albums/:albumId/face-match', async (req, res, next) => {
  try {
    const { faceDescriptor } = req.body;
    if (!Array.isArray(faceDescriptor) || faceDescriptor.length === 0) {
      return res.status(400).json({ error: 'faceDescriptor is required.' });
    }

    const album = await dbGet(`albums/${req.params.albumId}`);
    if (!album) return res.status(404).json({ error: 'Album not found.' });

    const event = await dbGet(`events/${album.eventId}`);
    if (!event || !event.published || event.archived) {
      return res.status(403).json({ error: 'This gallery is not published yet.' });
    }

    const photosMap = (await dbGet('photos')) || {};
    const albumPhotos = Object.values(photosMap).filter(
      (p) => p && p.eventId === event.id && p.albumId === album.id && p.status === 'ready'
    );

    const indexedPhotos = albumPhotos.filter(
      (p) => Array.isArray(p.faceDescriptors) && p.faceDescriptors.length > 0
    );

    if (indexedPhotos.length === 0) {
      return res.json({ needsClientScan: true, matches: [] });
    }

    const matches = [];
    for (const photo of indexedPhotos) {
      let bestDistance = Infinity;
      for (const desc of photo.faceDescriptors) {
        const dist = euclideanDistance(faceDescriptor, desc);
        if (dist < bestDistance) bestDistance = dist;
      }
      const confidence = distanceToConfidence(bestDistance);
      if (confidence >= 48) {
        matches.push({ photoId: photo.id, confidence });
      }
    }

    matches.sort((a, b) => b.confidence - a.confidence);
    res.json({ needsClientScan: false, matches });
  } catch (err) {
    next(err);
  }
});

router.post(
  '/public/albums/:albumId/upload',
  upload.array('files', 20),
  async (req, res, next) => {
    try {
      const album = await dbGet(`albums/${req.params.albumId}`);
      if (!album) return res.status(404).json({ error: 'Album not found.' });

      const event = await dbGet(`events/${album.eventId}`);
      if (!event || !event.published || event.archived) {
        return res.status(403).json({ error: 'This gallery is not published yet.' });
      }
      if (!req.files || req.files.length === 0) {
        return res.status(400).json({ error: 'No files uploaded.' });
      }

      const folders = await ensureEventDriveFolders(event.name, event.date);
      const batch = {};
      const now = new Date().toISOString();

      await Promise.all(
        req.files.map(async (file) => {
          const photoId = uuidv4();
          const up = await uploadBufferToStorage({
            buffer: file.buffer,
            fileName: file.originalname,
            mimeType: file.mimetype || 'image/jpeg',
            folderId: folders.previewsId,
            mode: folders.mode,
          });
          batch[photoId] = {
            id: photoId,
            eventId: event.id,
            albumId: album.id,
            originalName: file.originalname,
            status: 'ready',
            driveOriginalId: up.fileId,
            drivePreviewId: up.fileId,
            driveFolderPath: folders.folderPath,
            storageMode: folders.mode,
            previewUrl: `/api/photos/${photoId}/preview`,
            originalUrl: `/api/photos/${photoId}/download`,
            sizeOriginal: file.size,
            sizePreview: file.size,
            facesDetected: 0,
            faceDescriptors: [],
            matchedClients: {},
            isPublicEventPhoto: true,
            isFeatured: false,
            uploadedBy: 'client',
            createdAt: now,
          };
        })
      );

      await dbUpdate('photos', batch);
      res.status(201).json({ ok: true, count: req.files.length });
    } catch (err) {
      next(err);
    }
  }
);

export default router;
