import { useEffect, useState } from 'react';
import { fetchPublicDriveImageBlob } from '../utils/googleDrive';

// Limit concurrent image fetches so Google Drive doesn't rate-limit with 302/ORB
const MAX_CONCURRENT_LOADS = 4;
let activeLoads = 0;
const loadQueue = [];

function scheduleLoad(fn) {
  return new Promise((resolve, reject) => {
    loadQueue.push({ fn, resolve, reject });
    pumpQueue();
  });
}

function pumpQueue() {
  while (activeLoads < MAX_CONCURRENT_LOADS && loadQueue.length > 0) {
    const { fn, resolve, reject } = loadQueue.shift();
    activeLoads += 1;
    fn()
      .then(resolve)
      .catch(reject)
      .finally(() => {
        activeLoads -= 1;
        pumpQueue();
      });
  }
}

export default function DriveImage({
  fileId,
  alt,
  accessToken,
  apiKey,
  width = 900,
  className,
  style,
}) {
  const [src, setSrc] = useState('');
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let objectUrl = '';
    setSrc('');
    setFailed(false);

    async function load() {
      if (accessToken) {
        const res = await fetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
            fileId
          )}?alt=media`,
          {
            headers: { Authorization: `Bearer ${accessToken}` },
          }
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.blob();
      }

      if (apiKey) {
        return fetchPublicDriveImageBlob(fileId, apiKey);
      }

      throw new Error('Missing credentials for DriveImage');
    }

    scheduleLoad(load)
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setSrc(objectUrl);
      })
      .catch(() => {
        if (cancelled) return;
        if (!accessToken) {
          // Fallback to Google's direct CDN image endpoint with no-referrer
          setSrc(
            `https://lh3.googleusercontent.com/d/${encodeURIComponent(
              fileId
            )}=w${width}`
          );
        } else {
          setFailed(true);
        }
      });

    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [fileId, accessToken, apiKey, width]);

  if (failed) {
    return (
      <div
        className={className}
        style={{
          ...style,
          display: 'grid',
          placeItems: 'center',
          fontSize: '0.78rem',
          color: '#94a3b8',
          background: 'rgba(15, 23, 42, 0.5)',
        }}
      >
        Preview unavailable
      </div>
    );
  }

  if (!src) {
    return (
      <div
        className={className}
        style={{
          ...style,
          display: 'grid',
          placeItems: 'center',
          fontSize: '0.75rem',
          color: '#94a3b8',
          background: 'rgba(148, 163, 184, 0.12)',
        }}
      >
        Loading...
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      className={className}
      style={style}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}
