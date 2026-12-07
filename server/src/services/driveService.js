import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { google } from 'googleapis';
import { config } from '../config.js';

const LOCAL_STORAGE_DIR = path.join(config.rootDir, 'storage');
let driveClient = null;

function loadGoogleServiceAccount() {
  if (config.googleServiceAccountJson) {
    return JSON.parse(config.googleServiceAccountJson);
  }
  if (config.googleServiceAccountPath && fs.existsSync(config.googleServiceAccountPath)) {
    return JSON.parse(fs.readFileSync(config.googleServiceAccountPath, 'utf8'));
  }
  return null;
}

export function initDriveService() {
  if (!fs.existsSync(LOCAL_STORAGE_DIR)) {
    fs.mkdirSync(LOCAL_STORAGE_DIR, { recursive: true });
  }
  try {
    const creds = loadGoogleServiceAccount();
    if (creds) {
      const auth = new google.auth.JWT(
        creds.client_email,
        null,
        creds.private_key,
        ['https://www.googleapis.com/auth/drive']
      );
      driveClient = google.drive({ version: 'v3', auth });
      console.log('[Drive] Service Account Drive API initialized:', creds.client_email);
    } else {
      console.log('[Drive] No Service Account configured; using local private storage at', LOCAL_STORAGE_DIR);
    }
  } catch (err) {
    console.warn('[Drive] Failed to init Google Service Account, using local storage:', err.message);
    driveClient = null;
  }
}

export function isDriveConnected() {
  return Boolean(driveClient);
}

function sanitizeSegment(name) {
  return String(name || 'Event')
    .trim()
    .replace(/[<>:"/\\|?*]+/g, '_')
    .replace(/\s+/g, '_');
}

export function buildEventFolderName(eventName, eventDate) {
  const safeName = sanitizeSegment(eventName);
  const safeDate = sanitizeSegment(eventDate || new Date().toISOString().slice(0, 10));
  return `${safeName}_${safeDate}`;
}

async function findOrCreateDriveFolder(folderName, parentId) {
  const parent = parentId || config.googleDriveRootFolderId || 'root';
  const q = `name='${folderName.replace(/'/g, "\\'")}' and mimeType='application/vnd.google-apps.folder' and '${parent}' in parents and trashed=false`;
  const listRes = await driveClient.files.list({
    q,
    fields: 'files(id, name)',
    spaces: 'drive',
  });
  if (listRes.data.files && listRes.data.files.length > 0) {
    return listRes.data.files[0].id;
  }
  const createRes = await driveClient.files.create({
    requestBody: {
      name: folderName,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [parent],
    },
    fields: 'id',
  });
  return createRes.data.id;
}

export async function ensureEventDriveFolders(eventName, eventDate) {
  const folderName = buildEventFolderName(eventName, eventDate);
  const folderPath = `/${folderName}`;

  if (driveClient) {
    const eventFolderId = await findOrCreateDriveFolder(folderName, config.googleDriveRootFolderId || 'root');
    const originalsId = await findOrCreateDriveFolder('originals', eventFolderId);
    const previewsId = await findOrCreateDriveFolder('previews', eventFolderId);
    return { mode: 'drive', folderPath, eventFolderId, originalsId, previewsId };
  }

  const localEventDir = path.join(LOCAL_STORAGE_DIR, folderName);
  const originalsDir = path.join(localEventDir, 'originals');
  const previewsDir = path.join(localEventDir, 'previews');
  fs.mkdirSync(originalsDir, { recursive: true });
  fs.mkdirSync(previewsDir, { recursive: true });
  return { mode: 'local', folderPath, originalsId: originalsDir, previewsId: previewsDir };
}

export async function uploadBufferToStorage({ buffer, fileName, mimeType, folderId, mode }) {
  if (mode === 'drive' && driveClient) {
    const res = await driveClient.files.create({
      requestBody: {
        name: fileName,
        parents: [folderId],
      },
      media: {
        mimeType,
        body: Readable.from(buffer),
      },
      fields: 'id, name, size',
    });
    return { fileId: res.data.id, storageMode: 'drive' };
  }

  const safeFile = `${Date.now()}_${sanitizeSegment(fileName)}`;
  const targetPath = path.join(folderId, safeFile);
  fs.writeFileSync(targetPath, buffer);
  const relId = path.relative(LOCAL_STORAGE_DIR, targetPath).replace(/\\/g, '/');
  return { fileId: `local:${relId}`, storageMode: 'local' };
}

export async function getFileBufferFromStorage(fileId, { preview = false } = {}) {
  if (!fileId) {
    throw new Error('Missing fileId');
  }
  if (fileId.startsWith('local:')) {
    const rel = fileId.slice('local:'.length);
    const fullPath = path.resolve(LOCAL_STORAGE_DIR, rel);
    if (!fullPath.startsWith(LOCAL_STORAGE_DIR)) {
      throw new Error('Invalid storage path');
    }
    if (!fs.existsSync(fullPath)) {
      throw new Error('File not found in local storage');
    }
    return fs.readFileSync(fullPath);
  }

  if (fileId.startsWith('drive-public:')) {
    const rawId = fileId.slice('drive-public:'.length);
    if (driveClient) {
      const res = await driveClient.files.get(
        { fileId: rawId, alt: 'media' },
        { responseType: 'arraybuffer' }
      );
      return Buffer.from(res.data);
    }
    const url = preview
      ? `https://drive.google.com/thumbnail?id=${encodeURIComponent(rawId)}&sz=w1600`
      : `https://drive.google.com/uc?export=download&id=${encodeURIComponent(rawId)}`;
    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok) {
      throw new Error(`Failed to fetch Drive image (${res.status}). Ensure folder/files are shared.`);
    }
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.startsWith('image/') && !contentType.includes('octet-stream')) {
      throw new Error('Google Drive returned a non-image response. Ensure the file is shared publicly.');
    }
    return Buffer.from(await res.arrayBuffer());
  }

  if (!driveClient) {
    throw new Error('Google Drive service account is not configured');
  }
  const res = await driveClient.files.get(
    { fileId, alt: 'media' },
    { responseType: 'arraybuffer' }
  );
  return Buffer.from(res.data);
}

export async function deleteFileFromStorage(fileId) {
  if (!fileId || fileId.startsWith('drive-public:')) return;
  if (fileId.startsWith('local:')) {
    const rel = fileId.slice('local:'.length);
    const fullPath = path.resolve(LOCAL_STORAGE_DIR, rel);
    if (fullPath.startsWith(LOCAL_STORAGE_DIR) && fs.existsSync(fullPath)) {
      fs.unlinkSync(fullPath);
    }
    return;
  }
  if (driveClient) {
    await driveClient.files.delete({ fileId }).catch(() => {});
  }
}

export function extractDriveFolderIdFromUrl(url) {
  if (!url) return '';
  const match = String(url).match(/\/folders\/([a-zA-Z0-9_-]+)/);
  if (match) return match[1];
  const idMatch = String(url).match(/[?&]id=([a-zA-Z0-9_-]+)/);
  return idMatch ? idMatch[1] : '';
}

/**
 * Lists all image files inside a shared/public Google Drive folder.
 */
export async function listDriveFolderImages(folderId) {
  if (!folderId) return [];

  if (driveClient) {
    const images = [];
    let pageToken = '';
    do {
      const res = await driveClient.files.list({
        q: `'${folderId}' in parents and trashed=false and mimeType contains 'image/'`,
        fields: 'nextPageToken, files(id, name, mimeType, size)',
        pageSize: 500,
        pageToken: pageToken || undefined,
      });
      images.push(...(res.data.files || []));
      pageToken = res.data.nextPageToken || '';
    } while (pageToken);
    return images;
  }

  // Fallback 1: Google Drive embedded folder view (works for any "Anyone with the link" folder without API key)
  const viewUrl = `https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(folderId)}`;
  const viewRes = await fetch(viewUrl);
  if (!viewRes.ok) {
    throw new Error(
      `Could not access Drive folder (${viewRes.status}). Make sure sharing is set to "Anyone with the link can view".`
    );
  }
  const html = await viewRes.text();
  const re = new RegExp('id="entry-([a-zA-Z0-9_-]+)"[\\s\\S]*?flip-entry-title">([^<]+)<', 'g');
  const imageExtRe = /\.(jpe?g|png|webp|gif|bmp|heic|tiff?)$/i;
  const images = [];
  for (const match of html.matchAll(re)) {
    const id = match[1];
    const name = match[2].trim();
    if (imageExtRe.test(name)) {
      images.push({ id, name, mimeType: 'image/jpeg', size: 0 });
    }
  }
  return images;
}

/**
 * Creates (or finds) a Google Drive folder for an album under the event folder and generates a shareable link.
 */
export async function createAndShareAlbumDriveFolder(eventName, eventDate, albumName) {
  if (!driveClient) {
    return {
      driveFolderId: '',
      driveShareUrl: '',
      shared: false,
      note: 'Google Drive Service Account not configured; paste a Drive shareable link manually or add credentials in server/.env.',
    };
  }

  const eventFolderName = buildEventFolderName(eventName, eventDate);
  const eventFolderId = await findOrCreateDriveFolder(
    eventFolderName,
    config.googleDriveRootFolderId || 'root'
  );
  const albumFolderId = await findOrCreateDriveFolder(
    sanitizeSegment(albumName),
    eventFolderId
  );

  await driveClient.permissions.create({
    fileId: albumFolderId,
    requestBody: {
      role: 'reader',
      type: 'anyone',
    },
  });

  return {
    driveFolderId: albumFolderId,
    driveShareUrl: `https://drive.google.com/drive/folders/${albumFolderId}?usp=sharing`,
    shared: true,
    note: '',
  };
}
