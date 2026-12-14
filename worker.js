const DEFAULT_DB_URL = 'https://sumitkathrotiya-4ed65-default-rtdb.asia-southeast1.firebasedatabase.app';

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

let resolvedDbUrl = '';

function getDbBaseUrl(env) {
  return (resolvedDbUrl || env.FIREBASE_DATABASE_URL || DEFAULT_DB_URL).replace(/\/+$/, '');
}

function buildDbUrl(env, path, baseOverride = '') {
  const cleanPath = String(path || '').replace(/^\/+|\/+$/g, '');
  const auth = env.FIREBASE_DB_SECRET ? `?auth=${encodeURIComponent(env.FIREBASE_DB_SECRET)}` : '';
  const base = (baseOverride || getDbBaseUrl(env)).replace(/\/+$/, '');
  return `${base}/${cleanPath}.json${auth}`;
}

async function rtdbFetch(env, path, init) {
  let res = await fetch(buildDbUrl(env, path), init);
  if (res.status === 404) {
    const body = await res.clone().json().catch(() => null);
    if (body?.correctUrl) {
      resolvedDbUrl = body.correctUrl;
      res = await fetch(buildDbUrl(env, path, body.correctUrl), init);
    }
  }
  return res;
}

async function dbGet(env, path) {
  const res = await rtdbFetch(env, path);
  if (!res.ok) {
    if (res.status === 401) {
      throw new Error(
        'Firebase RTDB Permission denied (401). Set FIREBASE_DB_SECRET in Cloudflare Variables, or update Firebase Realtime Database Rules.'
      );
    }
    const text = await res.text().catch(() => '');
    throw new Error(`Firebase RTDB read failed (${res.status}): ${text}`);
  }
  return res.json();
}

async function dbSet(env, path, value) {
  const res = await rtdbFetch(env, path, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Firebase RTDB write failed (${res.status}): ${text}`);
  }
  return value;
}

async function dbUpdate(env, path, partial) {
  const res = await rtdbFetch(env, path, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(partial),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Firebase RTDB update failed (${res.status}): ${text}`);
  }
  return dbGet(env, path);
}

async function dbDelete(env, path) {
  const res = await rtdbFetch(env, path, { method: 'DELETE' });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Firebase RTDB delete failed (${res.status}): ${text}`);
  }
  return true;
}

async function logAudit(env, request, { action, targetType, targetId = '', details = '' }) {
  const id = crypto.randomUUID();
  const entry = {
    id,
    actorId: request.headers.get('x-admin-id') || 'owner-1',
    actorName: request.headers.get('x-admin-name') || 'Sumit (Owner)',
    action,
    targetType,
    targetId,
    details,
    timestamp: new Date().toISOString(),
  };
  await dbSet(env, `auditLogs/${id}`, entry).catch(() => {});
}

function generateEventCode(name = 'EVT') {
  const prefix = name
    .replace(/[^a-zA-Z0-9]/g, '')
    .toUpperCase()
    .slice(0, 4)
    .padEnd(3, 'X');
  return `${prefix}-${Math.floor(1000 + Math.random() * 9000)}`;
}

function extractDriveFolderIdFromUrl(url) {
  if (!url) return '';
  const match = String(url).match(/\/folders\/([a-zA-Z0-9_-]+)/);
  if (match) return match[1];
  const idMatch = String(url).match(/[?&]id=([a-zA-Z0-9_-]+)/);
  return idMatch ? idMatch[1] : '';
}

async function listDriveFolderImages(folderId) {
  if (!folderId) return [];
  const res = await fetch(`https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(folderId)}`);
  if (!res.ok) {
    throw new Error(`Could not access Drive folder (${res.status}). Ensure sharing is "Anyone with the link can view".`);
  }
  const html = await res.text();
  const re = new RegExp('id="entry-([a-zA-Z0-9_-]+)"[\\s\\S]*?flip-entry-title">([^<]+)<', 'g');
  const imageExtRe = /\.(jpe?g|png|webp|gif|bmp|heic|tiff?)$/i;
  const images = [];
  for (const m of html.matchAll(re)) {
    const name = m[2].trim();
    if (imageExtRe.test(name)) {
      images.push({ id: m[1], name });
    }
  }
  return images;
}

function euclideanDistance(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) return Infinity;
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    sum += d * d;
  }
  return Math.sqrt(sum);
}

function distanceToConfidence(distance) {
  if (!Number.isFinite(distance)) return 0;
  return Math.round(Math.max(0, Math.min(99, (1 - distance / 1.1) * 100)));
}

function sanitizePhotoForClient(photo, clientId) {
  const match = clientId ? photo.matchedClients?.[clientId] : null;
  return {
    id: photo.id,
    eventId: photo.eventId,
    albumId: photo.albumId || '',
    originalName: photo.originalName,
    previewUrl: `/api/photos/${photo.id}/preview`,
    downloadUrl: `/api/photos/${photo.id}/download`,
    sizePreview: photo.sizePreview || 0,
    sizeOriginal: photo.sizeOriginal || 0,
    isFeatured: Boolean(photo.isFeatured),
    isPublicEventPhoto: Boolean(photo.isPublicEventPhoto),
    matchConfidence: match?.confidence ?? null,
    matchStatus: match?.status ?? (photo.isPublicEventPhoto ? 'event_wide' : null),
    createdAt: photo.createdAt,
  };
}

async function syncAlbumFromDrive(env, album, actorId = 'system') {
  if (!album?.driveFolderId) return { imported: 0, totalFound: 0 };
  const files = await listDriveFolderImages(album.driveFolderId);
  const existingPhotos = Object.values((await dbGet(env, 'photos')) || {});
  const existingIds = new Set(
    existingPhotos.filter((p) => p && p.eventId === album.eventId).map((p) => p.driveOriginalId)
  );

  const batch = {};
  const now = new Date().toISOString();
  let imported = 0;

  for (const file of files) {
    const driveRef = `drive-public:${file.id}`;
    if (existingIds.has(driveRef)) continue;
    const photoId = crypto.randomUUID();
    batch[photoId] = {
      id: photoId,
      eventId: album.eventId,
      albumId: album.id,
      originalName: file.name || `drive_${file.id}.jpg`,
      status: 'ready',
      driveOriginalId: driveRef,
      drivePreviewId: driveRef,
      driveFolderPath: album.driveShareUrl || `/${album.name}`,
      storageMode: 'drive_link',
      previewUrl: `/api/photos/${photoId}/preview`,
      originalUrl: `/api/photos/${photoId}/download`,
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
    await dbUpdate(env, 'photos', batch);
  }
  return { imported, totalFound: files.length };
}

async function handleApi(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api/, '') || '/';
  const method = request.method.toUpperCase();

  if (method === 'GET' && path === '/health') {
    return jsonResponse({
      ok: true,
      runtime: 'cloudflare-worker',
      firebaseConnected: true,
      driveConnected: false,
      timestamp: new Date().toISOString(),
    });
  }

  if (method === 'GET' && path === '/stream') {
    return new Response(': connected\n\n', {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
      },
    });
  }

  if (path === '/studio') {
    if (method === 'GET') {
      const settings = (await dbGet(env, 'studioSettings')) || {
        name: 'Apt Aura Photography',
        tagline: 'Timeless Wedding & Event Storytelling',
        primaryColor: '#4f46e5',
        previewMaxEdge: Number(env.PREVIEW_MAX_EDGE || 1920),
        previewTargetKb: Number(env.PREVIEW_TARGET_KB || 350),
        retentionDays: Number(env.RETENTION_DAYS || 180),
      };
      return jsonResponse(settings);
    }
    if (method === 'PUT') {
      const body = await request.json();
      const updated = await dbUpdate(env, 'studioSettings', body);
      return jsonResponse(updated);
    }
  }

  if (path === '/team') {
    if (method === 'GET') {
      const team = (await dbGet(env, 'team')) || {};
      const list = Object.values(team).filter((m) => m && m.status !== 'removed');
      if (list.length === 0) {
        const owner = {
          id: 'owner-1',
          name: 'Sumit (Owner)',
          email: 'patelsumit75757@gmail.com',
          phone: '+919876543210',
          role: 'owner',
          status: 'active',
          createdAt: new Date().toISOString(),
        };
        await dbSet(env, 'team/owner-1', owner);
        return jsonResponse([owner]);
      }
      return jsonResponse(list);
    }
    if (method === 'POST') {
      const { name, email, phone = '', role = 'editor' } = await request.json();
      if (!name || !email) return jsonResponse({ error: 'Name and email are required.' }, 400);
      const id = crypto.randomUUID();
      const member = { id, name, email, phone, role, status: 'active', createdAt: new Date().toISOString() };
      await dbSet(env, `team/${id}`, member);
      return jsonResponse(member, 201);
    }
  }

  const teamMatch = path.match(/^\/team\/([^/]+)$/);
  if (teamMatch) {
    const id = teamMatch[1];
    if (method === 'PATCH') {
      const body = await request.json();
      return jsonResponse(await dbUpdate(env, `team/${id}`, body));
    }
    if (method === 'DELETE') {
      await dbUpdate(env, `team/${id}`, { status: 'removed' });
      return jsonResponse({ ok: true });
    }
  }

  if (method === 'GET' && path === '/audit-logs') {
    const logs = Object.values((await dbGet(env, 'auditLogs')) || {}).sort((a, b) =>
      (b.timestamp || '').localeCompare(a.timestamp || '')
    );
    return jsonResponse(logs.slice(0, 100));
  }

  if (method === 'GET' && path === '/notifications') {
    const list = Object.values((await dbGet(env, 'notifications')) || {}).sort((a, b) =>
      (b.sentAt || '').localeCompare(a.sentAt || '')
    );
    return jsonResponse(list.slice(0, 100));
  }

  if (path === '/events') {
    if (method === 'GET') {
      const [eventsMap, photosMap] = await Promise.all([
        dbGet(env, 'events'),
        dbGet(env, 'photos'),
      ]);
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
              Object.values(p.matchedClients || {}).some((m) => m.status === 'pending_review' || m.flaggedByClient)
            ).length,
          };
        })
        .sort((a, b) => (a.date || '').localeCompare(b.date || ''));
      return jsonResponse(events);
    }
    if (method === 'POST') {
      const body = await request.json();
      if (!body.name || !body.date) return jsonResponse({ error: 'Event name and date are required.' }, 400);
      const id = crypto.randomUUID();
      const event = {
        id,
        name: String(body.name).trim(),
        date: body.date,
        time: body.time || '10:00',
        location: body.location || '',
        clientName: body.clientName || '',
        clientPhone: body.clientPhone || '',
        clientEmail: body.clientEmail || '',
        eventCode: generateEventCode(body.name),
        published: false,
        releasedForDownload: false,
        archived: false,
        assignments: body.assignments || [],
        createdAt: new Date().toISOString(),
      };
      await dbSet(env, `events/${id}`, event);
      await logAudit(env, request, { action: 'event_created', targetType: 'event', targetId: id, details: event.name });
      return jsonResponse(event, 201);
    }
  }

  const eventMatch = path.match(/^\/events\/([^/]+)$/);
  if (eventMatch) {
    const id = eventMatch[1];
    if (method === 'PATCH') {
      const body = await request.json();
      const updated = await dbUpdate(env, `events/${id}`, body);
      await logAudit(env, request, { action: 'event_updated', targetType: 'event', targetId: id });
      return jsonResponse(updated);
    }
    if (method === 'DELETE') {
      await dbDelete(env, `events/${id}`);
      return jsonResponse({ ok: true });
    }
  }

  const eventAlbumsMatch = path.match(/^\/events\/([^/]+)\/albums$/);
  if (eventAlbumsMatch) {
    const eventId = eventAlbumsMatch[1];
    if (method === 'GET') {
      const albums = Object.values((await dbGet(env, 'albums')) || {}).filter((a) => a && a.eventId === eventId);
      return jsonResponse(albums);
    }
    if (method === 'POST') {
      const body = await request.json();
      if (!body.name) return jsonResponse({ error: 'Album name is required.' }, 400);
      const id = crypto.randomUUID();
      const driveShareUrl = String(body.driveShareUrl || '').trim();
      const driveFolderId = extractDriveFolderIdFromUrl(driveShareUrl);
      const album = {
        id,
        eventId,
        name: String(body.name).trim(),
        description: String(body.description || '').trim(),
        driveFolderId,
        driveShareUrl,
        allowClientDriveLink: Boolean(body.allowClientDriveLink),
        createdAt: new Date().toISOString(),
      };
      await dbSet(env, `albums/${id}`, album);
      let syncResult = { imported: 0, totalFound: 0 };
      let note = '';
      if (driveFolderId) {
        try {
          syncResult = await syncAlbumFromDrive(env, album);
        } catch (err) {
          note = err.message;
        }
      }
      return jsonResponse({ ...album, note, syncResult }, 201);
    }
  }

  const albumSyncMatch = path.match(/^\/albums\/([^/]+)\/sync$/);
  if (albumSyncMatch && method === 'POST') {
    const album = await dbGet(env, `albums/${albumSyncMatch[1]}`);
    if (!album) return jsonResponse({ error: 'Album not found.' }, 404);
    const result = await syncAlbumFromDrive(env, album);
    return jsonResponse({ ok: true, ...result });
  }

  const albumMatch = path.match(/^\/albums\/([^/]+)$/);
  if (albumMatch) {
    const id = albumMatch[1];
    if (method === 'PATCH') {
      const body = await request.json();
      if (body.driveShareUrl !== undefined) {
        body.driveFolderId = extractDriveFolderIdFromUrl(body.driveShareUrl);
      }
      return jsonResponse(await dbUpdate(env, `albums/${id}`, body));
    }
    if (method === 'DELETE') {
      await dbDelete(env, `albums/${id}`);
      return jsonResponse({ ok: true });
    }
  }

  if (path === '/photos/register' && method === 'POST') {
    const { eventId, albumId = '', items = [] } = await request.json();
    if (!eventId || !Array.isArray(items) || items.length === 0) {
      return jsonResponse({ error: 'eventId and items are required.' }, 400);
    }
    const batch = {};
    const now = new Date().toISOString();
    const actorId = request.headers.get('x-admin-id') || 'owner-1';
    for (const item of items) {
      const photoId = crypto.randomUUID();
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
        uploadedBy: actorId,
        createdAt: now,
      };
    }
    await dbUpdate(env, 'photos', batch);
    await logAudit(env, request, {
      action: 'photos_uploaded',
      targetType: 'event',
      targetId: eventId,
      details: `${items.length} photo(s) uploaded to Drive`,
    });
    return jsonResponse({ ok: true, count: items.length }, 201);
  }

  if (path === '/photos/upload-compressed' && method === 'POST') {
    const formData = await request.formData();
    const eventId = formData.get('eventId');
    const albumId = formData.get('albumId') || '';
    const files = formData.getAll('files');
    if (!eventId || !files || files.length === 0) {
      return jsonResponse({ error: 'eventId and compressed files are required.' }, 400);
    }

    let descriptorsByIndex = {};
    const descJson = formData.get('faceDescriptorsJson');
    if (descJson) {
      try {
        descriptorsByIndex = JSON.parse(String(descJson));
      } catch {
        descriptorsByIndex = {};
      }
    }

    const photoBatch = {};
    const blobBatch = {};
    const now = new Date().toISOString();
    const actorId = request.headers.get('x-admin-id') || 'owner-1';

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (typeof file === 'string') continue;
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = '';
      for (let j = 0; j < bytes.length; j += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(j, j + 0x8000));
      }
      const b64 = btoa(binary);
      const photoId = crypto.randomUUID();
      const faceDescriptors = Array.isArray(descriptorsByIndex[i]) ? descriptorsByIndex[i] : [];

      blobBatch[photoId] = b64;
      photoBatch[photoId] = {
        id: photoId,
        eventId,
        albumId: String(albumId || ''),
        originalName: file.name || 'photo.jpg',
        status: 'ready',
        driveOriginalId: `rtdb-blob:${photoId}`,
        drivePreviewId: `rtdb-blob:${photoId}`,
        storageMode: 'rtdb_blob',
        previewUrl: `/api/photos/${photoId}/preview`,
        originalUrl: `/api/photos/${photoId}/download`,
        sizeOriginal: bytes.length,
        sizePreview: bytes.length,
        facesDetected: faceDescriptors.length,
        faceDescriptors,
        matchedClients: {},
        isPublicEventPhoto: false,
        isFeatured: false,
        uploadedBy: actorId,
        createdAt: now,
      };
    }

    await dbUpdate(env, 'photoBlobs', blobBatch);
    await dbUpdate(env, 'photos', photoBatch);
    return jsonResponse({ ok: true, count: Object.keys(photoBatch).length }, 201);
  }

  if (path === '/upload' && method === 'POST') {
    return jsonResponse(
      {
        error:
          'Use frontend-compressed upload (/api/photos/upload-compressed) or sign in with Google Drive.',
      },
      400
    );
  }

  const eventPhotosMatch = path.match(/^\/events\/([^/]+)\/photos$/);
  if (eventPhotosMatch && method === 'GET') {
    const eventId = eventPhotosMatch[1];
    const [photosMap, clientsMap] = await Promise.all([dbGet(env, 'photos'), dbGet(env, 'clients')]);
    const photos = Object.values(photosMap || {})
      .filter((p) => p && p.eventId === eventId)
      .map(({ faceDescriptors, ...safe }) => ({
        ...safe,
        hasFaceEmbeddings: Array.isArray(faceDescriptors) && faceDescriptors.length > 0,
      }));
    const clients = Object.values(clientsMap || {})
      .filter((c) => c && c.eventId === eventId)
      .map(({ faceDescriptor, ...safe }) => safe);
    return jsonResponse({ photos, clients });
  }

  const photoPreviewMatch = path.match(/^\/photos\/([^/]+)\/(preview|download)$/);
  if (photoPreviewMatch && method === 'GET') {
    const [, photoId, action] = photoPreviewMatch;
    const photo = await dbGet(env, `photos/${photoId}`);
    if (!photo) return jsonResponse({ error: 'Photo not found.' }, 404);
    const event = await dbGet(env, `events/${photo.eventId}`);
    const isAdmin = url.searchParams.get('admin') === '1';
    if (action === 'preview' && !isAdmin && (!event?.published || event?.archived)) {
      return jsonResponse({ error: 'Gallery is not currently live.' }, 403);
    }
    if (action === 'download' && !isAdmin && (!event?.published || !event?.releasedForDownload)) {
      return jsonResponse({ error: 'Downloads have not been released yet.' }, 403);
    }
    const ref = action === 'preview' ? photo.drivePreviewId : photo.driveOriginalId;
    if (ref?.startsWith('drive-public:')) {
      const rawId = ref.slice('drive-public:'.length);
      const targetUrl =
        action === 'preview'
          ? `https://drive.google.com/thumbnail?id=${encodeURIComponent(rawId)}&sz=w1600`
          : `https://drive.google.com/uc?export=download&id=${encodeURIComponent(rawId)}`;
      const upstream = await fetch(targetUrl, { redirect: 'follow' });
      const headers = new Headers(upstream.headers);
      headers.set('Cache-Control', 'no-store');
      return new Response(upstream.body, { status: upstream.status, headers });
    }
    if (ref?.startsWith('rtdb-blob:')) {
      const blobId = ref.slice('rtdb-blob:'.length);
      const b64 = await dbGet(env, `photoBlobs/${blobId}`);
      if (!b64) return jsonResponse({ error: 'Image data not found.' }, 404);
      const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      return new Response(bin, {
        status: 200,
        headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' },
      });
    }
    return jsonResponse({ error: 'Image storage requires Node server for local files.' }, 400);
  }

  const photoMatchesMatch = path.match(/^\/photos\/([^/]+)\/matches$/);
  if (photoMatchesMatch && method === 'PATCH') {
    const photoId = photoMatchesMatch[1];
    const photo = await dbGet(env, `photos/${photoId}`);
    if (!photo) return jsonResponse({ error: 'Photo not found.' }, 404);
    const { clientId, action, isFeatured, isPublicEventPhoto } = await request.json();
    const patch = {};
    if (typeof isFeatured === 'boolean') patch.isFeatured = isFeatured;
    if (typeof isPublicEventPhoto === 'boolean') patch.isPublicEventPhoto = isPublicEventPhoto;
    if (clientId && action) {
      const matchedClients = { ...(photo.matchedClients || {}) };
      matchedClients[clientId] = {
        ...(matchedClients[clientId] || { clientId, clientName: 'Client' }),
        status: action === 'approve' || action === 'add' ? 'approved' : 'rejected',
        flaggedByClient: false,
        updatedAt: new Date().toISOString(),
      };
      patch.matchedClients = matchedClients;
    }
    return jsonResponse(await dbUpdate(env, `photos/${photoId}`, patch));
  }

  const publicAlbumMatch = path.match(/^\/public\/albums\/([^/]+)$/);
  if (publicAlbumMatch && method === 'GET') {
    const album = await dbGet(env, `albums/${publicAlbumMatch[1]}`);
    if (!album) return jsonResponse({ error: 'Album not found.' }, 404);
    const [event, studio, photosMap] = await Promise.all([
      dbGet(env, `events/${album.eventId}`),
      dbGet(env, 'studioSettings'),
      dbGet(env, 'photos'),
    ]);
    if (!event || !event.published || event.archived) {
      return jsonResponse({ error: 'This gallery is not published yet.' }, 403);
    }
    const photos = Object.values(photosMap || {})
      .filter((p) => p && p.eventId === event.id && p.albumId === album.id && p.status === 'ready')
      .map((p) => sanitizePhotoForClient(p, null));
    return jsonResponse({
      studio: studio || {},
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
      photos,
    });
  }

  const publicUploadMatch = path.match(/^\/public\/albums\/([^/]+)\/upload$/);
  if (publicUploadMatch && method === 'POST') {
    const album = await dbGet(env, `albums/${publicUploadMatch[1]}`);
    if (!album) return jsonResponse({ error: 'Album not found.' }, 404);
    const event = await dbGet(env, `events/${album.eventId}`);
    if (!event || !event.published || event.archived) {
      return jsonResponse({ error: 'This gallery is not published yet.' }, 403);
    }
    const formData = await request.formData();
    const files = formData.getAll('files');
    if (!files || files.length === 0) {
      return jsonResponse({ error: 'No files uploaded.' }, 400);
    }

    const photoBatch = {};
    const blobBatch = {};
    const now = new Date().toISOString();

    for (const file of files) {
      if (typeof file === 'string') continue;
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      const b64 = btoa(binary);
      const photoId = crypto.randomUUID();
      blobBatch[photoId] = b64;
      photoBatch[photoId] = {
        id: photoId,
        eventId: event.id,
        albumId: album.id,
        originalName: file.name || 'client_photo.jpg',
        status: 'ready',
        driveOriginalId: `rtdb-blob:${photoId}`,
        drivePreviewId: `rtdb-blob:${photoId}`,
        storageMode: 'rtdb_blob',
        previewUrl: `/api/photos/${photoId}/preview`,
        originalUrl: `/api/photos/${photoId}/download`,
        sizeOriginal: bytes.length,
        sizePreview: bytes.length,
        facesDetected: 0,
        faceDescriptors: [],
        matchedClients: {},
        isPublicEventPhoto: true,
        isFeatured: false,
        uploadedBy: 'client',
        createdAt: now,
      };
    }

    await dbUpdate(env, 'photoBlobs', blobBatch);
    await dbUpdate(env, 'photos', photoBatch);
    return jsonResponse({ ok: true, count: Object.keys(photoBatch).length }, 201);
  }

  const publicFaceMatch = path.match(/^\/public\/albums\/([^/]+)\/face-match$/);
  if (publicFaceMatch && method === 'POST') {
    const { faceDescriptor } = await request.json();
    const album = await dbGet(env, `albums/${publicFaceMatch[1]}`);
    if (!album) return jsonResponse({ error: 'Album not found.' }, 404);
    const photosMap = (await dbGet(env, 'photos')) || {};
    const indexed = Object.values(photosMap).filter(
      (p) => p && p.albumId === album.id && Array.isArray(p.faceDescriptors) && p.faceDescriptors.length > 0
    );
    if (indexed.length === 0) return jsonResponse({ needsClientScan: true, matches: [] });
    const matches = [];
    for (const p of indexed) {
      let best = Infinity;
      for (const d of p.faceDescriptors) {
        const dist = euclideanDistance(faceDescriptor, d);
        if (dist < best) best = dist;
      }
      const confidence = distanceToConfidence(best);
      if (confidence >= 48) matches.push({ photoId: p.id, confidence });
    }
    return jsonResponse({ needsClientScan: false, matches });
  }

  if (path === '/clients/auth' && method === 'POST') {
    const { eventCode, phone = '', email = '', name = 'Guest', faceDescriptor = [] } = await request.json();
    const events = Object.values((await dbGet(env, 'events')) || {});
    const event = events.find(
      (e) => e && e.eventCode?.toUpperCase() === String(eventCode || '').trim().toUpperCase()
    );
    if (!event) return jsonResponse({ error: 'Invalid event code.' }, 404);
    if (!event.published || event.archived) return jsonResponse({ error: 'This gallery is not published yet.' }, 403);
    const clientId = crypto.randomUUID();
    const client = { id: clientId, eventId: event.id, name, phone, email, faceDescriptor, createdAt: new Date().toISOString() };
    await dbSet(env, `clients/${clientId}`, client);
    return jsonResponse({ client: { id: clientId, eventId: event.id, name, phone, email }, event, matchSummary: { autoCount: 0, reviewCount: 0 } });
  }

  const clientGalleryMatch = path.match(/^\/clients\/([^/]+)\/gallery$/);
  if (clientGalleryMatch && method === 'GET') {
    const client = await dbGet(env, `clients/${clientGalleryMatch[1]}`);
    if (!client) return jsonResponse({ error: 'Client not found.' }, 404);
    const [event, studio, photosMap, favMap, albumsMap] = await Promise.all([
      dbGet(env, `events/${client.eventId}`),
      dbGet(env, 'studioSettings'),
      dbGet(env, 'photos'),
      dbGet(env, `favorites/${client.eventId}/${client.id}`),
      dbGet(env, 'albums'),
    ]);
    if (!event || !event.published || event.archived) {
      return jsonResponse({ error: 'This gallery is not currently live.' }, 403);
    }
    const photos = Object.values(photosMap || {})
      .filter((p) => p && p.eventId === event.id && p.status === 'ready')
      .filter((p) => p.isPublicEventPhoto || p.matchedClients?.[client.id]?.status === 'auto' || p.matchedClients?.[client.id]?.status === 'approved')
      .map((p) => sanitizePhotoForClient(p, client.id));
    const albums = Object.values(albumsMap || {})
      .filter((a) => a && a.eventId === event.id)
      .map((a) => ({
        id: a.id,
        name: a.name,
        driveShareUrl: event.releasedForDownload || a.allowClientDriveLink ? a.driveShareUrl || '' : '',
      }));
    return jsonResponse({ studio: studio || {}, event, albums, photos, favorites: favMap || {}, pendingReviewCount: 0 });
  }

  if (path === '/favorites/toggle' && method === 'POST') {
    const { eventId, clientId, photoId } = await request.json();
    const key = `favorites/${eventId}/${clientId}/${photoId}`;
    const existing = await dbGet(env, key);
    if (existing) {
      await dbDelete(env, key);
      return jsonResponse({ favorited: false });
    }
    await dbSet(env, key, true);
    return jsonResponse({ favorited: true });
  }

  return jsonResponse({ error: `Not found: ${method} /api${path}` }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try {
        return await handleApi(request, env);
      } catch (err) {
        return jsonResponse({ error: err.message || 'Internal Worker Error' }, 500);
      }
    }
    return env.ASSETS.fetch(request);
  },
};
