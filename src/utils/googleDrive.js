const DRIVE_FILES_API = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_UPLOAD_API =
  'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,size,webViewLink,parents';

/**
 * Escapes single quotes and backslashes for Google Drive query strings.
 */
function escapeDriveQueryValue(value) {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * Finds an existing non-trashed folder by name in Google Drive, or creates it if missing.
 * Supports nested folder paths separated by "/" (e.g. "Photos/2026/Vacation").
 */
export async function findOrCreateFolderPath(accessToken, folderPath) {
  const segments = folderPath
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);

  if (segments.length === 0) {
    return null;
  }

  let parentId = 'root';

  for (const folderName of segments) {
    const escapedName = escapeDriveQueryValue(folderName);
    const query = `name='${escapedName}' and mimeType='application/vnd.google-apps.folder' and '${parentId}' in parents and trashed=false`;
    const searchUrl = `${DRIVE_FILES_API}?q=${encodeURIComponent(
      query
    )}&fields=files(id,name)&spaces=drive`;

    const searchRes = await fetch(searchUrl, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });

    if (!searchRes.ok) {
      const errBody = await searchRes.json().catch(() => ({}));
      const msg =
        errBody?.error?.message ||
        `Failed to search Google Drive folder (${searchRes.status})`;
      throw new Error(msg);
    }

    const searchData = await searchRes.json();
    if (searchData.files && searchData.files.length > 0) {
      parentId = searchData.files[0].id;
      continue;
    }

    const createRes = await fetch(DRIVE_FILES_API, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: folderName,
        mimeType: 'application/vnd.google-apps.folder',
        parents: [parentId],
      }),
    });

    if (!createRes.ok) {
      const errBody = await createRes.json().catch(() => ({}));
      const msg =
        errBody?.error?.message ||
        `Failed to create folder "${folderName}" (${createRes.status})`;
      throw new Error(msg);
    }

    const created = await createRes.json();
    parentId = created.id;
  }

  return parentId;
}

/**
 * Lists all non-trashed file names inside a Google Drive folder (or 'root' if folderId is null).
 * Returns a Set of lowercase file names for fast duplicate detection.
 */
export async function listFolderFileNames(accessToken, folderId) {
  const parent = folderId || 'root';
  const names = new Set();
  let pageToken = '';

  do {
    const query = `'${parent}' in parents and trashed=false and mimeType!='application/vnd.google-apps.folder'`;
    const url = `${DRIVE_FILES_API}?q=${encodeURIComponent(
      query
    )}&fields=nextPageToken,files(id,name)&pageSize=1000&spaces=drive${
      pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''
    }`;

    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });

    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      throw new Error(
        errBody?.error?.message ||
          `Failed to list existing files in folder (${res.status})`
      );
    }

    const data = await res.json();
    for (const file of data.files || []) {
      if (file.name) {
        names.add(file.name.toLowerCase());
      }
    }
    pageToken = data.nextPageToken || '';
  } while (pageToken);

  return names;
}

/**
 * Lists folders in the signed-in user's Google Drive, ordered by most recently modified.
 */
export async function listDriveFolders(accessToken) {
  const query = `mimeType='application/vnd.google-apps.folder' and trashed=false`;
  const url = `${DRIVE_FILES_API}?q=${encodeURIComponent(
    query
  )}&orderBy=modifiedTime desc&pageSize=100&fields=files(id,name,modifiedTime,shared)&spaces=drive`;

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(
      errBody?.error?.message || `Failed to list Drive folders (${res.status})`
    );
  }

  const data = await res.json();
  return data.files || [];
}

/**
 * Lists image files inside a Drive folder (authenticated admin call).
 */
export async function listImagesInFolder(accessToken, folderId) {
  const query = `'${folderId}' in parents and mimeType contains 'image/' and trashed=false`;
  const url = `${DRIVE_FILES_API}?q=${encodeURIComponent(
    query
  )}&orderBy=createdTime desc&pageSize=200&fields=files(id,name,mimeType,size,thumbnailLink,webContentLink,createdTime)&spaces=drive`;

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(
      errBody?.error?.message || `Failed to list folder images (${res.status})`
    );
  }

  const data = await res.json();
  return data.files || [];
}

/**
 * Makes a Drive folder readable by anyone with the link so client gallery links work without login.
 */
export async function shareFolderPublicly(accessToken, folderId) {
  const permUrl = `${DRIVE_FILES_API}/${encodeURIComponent(folderId)}/permissions`;
  const res = await fetch(permUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      role: 'reader',
      type: 'anyone',
    }),
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(
      errBody?.error?.message ||
        `Failed to enable public link sharing (${res.status})`
    );
  }

  return res.json();
}

/**
 * Lists images in a publicly shared Drive folder using the Google API key (no user login required).
 */
export async function listPublicFolderImages(folderId, apiKey) {
  const query = `'${folderId}' in parents and mimeType contains 'image/' and trashed=false`;
  const url = `${DRIVE_FILES_API}?q=${encodeURIComponent(
    query
  )}&orderBy=createdTime desc&pageSize=200&fields=files(id,name,mimeType,size,createdTime)&key=${encodeURIComponent(
    apiKey
  )}`;

  const res = await fetch(url);
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    const rawMsg = errBody?.error?.message || '';
    if (
      res.status === 403 ||
      rawMsg.toLowerCase().includes('permission denied') ||
      rawMsg.toLowerCase().includes('blocked')
    ) {
      throw new Error(
        `Google Drive API permission denied (${rawMsg || res.status}). In Google Cloud Console (project sumitkathrotiya-4ed65): enable "Google Drive API" and allow it under APIs & Services → Credentials → API key restrictions.`
      );
    }
    throw new Error(
      rawMsg ||
        'Could not load this gallery. Make sure the folder link is shared publicly.'
    );
  }

  const data = await res.json();
  return data.files || [];
}

/**
 * Fetches a publicly shared Drive image as a Blob (CORS-enabled for canvas/face-api & clean downloads).
 */
export async function fetchPublicDriveImageBlob(fileId, apiKey) {
  const url = `${DRIVE_FILES_API}/${encodeURIComponent(
    fileId
  )}?alt=media&key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch image (${res.status})`);
  }
  return res.blob();
}

export function getDriveThumbnailUrl(fileId, width = 1000) {
  return `https://drive.google.com/thumbnail?id=${encodeURIComponent(
    fileId
  )}&sz=w${width}`;
}

/**
 * Uploads a Blob/File to Google Drive with multipart upload and progress callback.
 */
export function uploadFileToDrive({
  accessToken,
  fileBlob,
  blob,
  fileName,
  folderId,
  onProgress,
}) {
  return new Promise((resolve, reject) => {
    const actualBlob = fileBlob || blob;
    const metadata = {
      name: fileName,
      mimeType: actualBlob?.type || 'image/jpeg',
    };
    if (folderId) {
      metadata.parents = [folderId];
    }

    const boundary = `drivedrop_${Date.now()}_${Math.random()
      .toString(36)
      .slice(2)}`;
    const delimiter = `--${boundary}\r\n`;
    const closeDelimiter = `\r\n--${boundary}--`;

    const metadataPart =
      `${delimiter}` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n`;

    const mediaHeader =
      `${delimiter}` +
      `Content-Type: ${metadata.mimeType}\r\n\r\n`;

    const bodyBlob = new Blob([
      metadataPart,
      mediaHeader,
      actualBlob,
      closeDelimiter,
    ]);

    const xhr = new XMLHttpRequest();
    xhr.open('POST', DRIVE_UPLOAD_API, true);
    xhr.setRequestHeader('Authorization', `Bearer ${accessToken}`);
    xhr.setRequestHeader(
      'Content-Type',
      `multipart/related; boundary=${boundary}`
    );

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && typeof onProgress === 'function') {
        const pct = Math.min(100, Math.round((event.loaded / event.total) * 100));
        onProgress(pct);
      }
    };

    xhr.onload = () => {
      try {
        const parsed = JSON.parse(xhr.responseText || '{}');
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(parsed);
        } else {
          reject(
            new Error(
              parsed?.error?.message ||
                `Google Drive upload failed with status ${xhr.status}`
            )
          );
        }
      } catch {
        reject(
          new Error(`Google Drive upload failed with status ${xhr.status}`)
        );
      }
    };

    xhr.onerror = () => {
      const err = new Error('Network error while uploading to Google Drive.');
      err.isNetworkError = true;
      reject(err);
    };

    xhr.send(bodyBlob);
  });
}
