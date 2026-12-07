import { useEffect, useState } from 'react';
import {
  listDriveFolders,
  listImagesInFolder,
  shareFolderPublicly,
} from '../utils/googleDrive';
import { formatBytes } from '../utils/compressImage';
import DriveImage from './DriveImage';

export default function AdminGallery({ driveToken, preferredFolderName }) {
  const [folders, setFolders] = useState([]);
  const [loadingFolders, setLoadingFolders] = useState(false);
  const [selectedFolder, setSelectedFolder] = useState(null);

  const [images, setImages] = useState([]);
  const [loadingImages, setLoadingImages] = useState(false);

  const [sharingMode, setSharingMode] = useState('');
  const [generatedLinks, setGeneratedLinks] = useState(null);
  const [copiedKey, setCopiedKey] = useState('');
  const [error, setError] = useState('');

  async function loadFolders() {
    if (!driveToken) return;
    setError('');
    setLoadingFolders(true);
    try {
      const list = await listDriveFolders(driveToken);
      setFolders(list);
      if (list.length > 0 && !selectedFolder) {
        const preferred = list.find(
          (f) =>
            preferredFolderName &&
            f.name.toLowerCase() === preferredFolderName.trim().toLowerCase()
        );
        setSelectedFolder(preferred || list[0]);
      }
    } catch (err) {
      setError(err?.message || 'Failed to load folders from Google Drive.');
    } finally {
      setLoadingFolders(false);
    }
  }

  useEffect(() => {
    loadFolders();
  }, [driveToken]);

  useEffect(() => {
    if (!driveToken || !selectedFolder) {
      setImages([]);
      return;
    }

    let cancelled = false;
    setLoadingImages(true);
    setError('');
    setGeneratedLinks(null);

    listImagesInFolder(driveToken, selectedFolder.id)
      .then((imgs) => {
        if (!cancelled) setImages(imgs);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err?.message || 'Failed to load images in this folder.');
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingImages(false);
      });

    return () => {
      cancelled = true;
    };
  }, [driveToken, selectedFolder]);

  async function handleGenerateLinks(focusMode) {
    if (!driveToken || !selectedFolder) return;
    setError('');
    setSharingMode(focusMode);

    try {
      await shareFolderPublicly(driveToken, selectedFolder.id);
      const base = `${window.location.origin}${window.location.pathname}`;
      const encodedId = encodeURIComponent(selectedFolder.id);
      const encodedName = encodeURIComponent(selectedFolder.name);

      const galleryUrl = `${base}?mode=gallery&folderId=${encodedId}&name=${encodedName}`;
      const selfieUrl = `${base}?mode=selfie&folderId=${encodedId}&name=${encodedName}`;

      setGeneratedLinks({ galleryUrl, selfieUrl });

      const targetUrl = focusMode === 'selfie' ? selfieUrl : galleryUrl;
      await navigator.clipboard?.writeText(targetUrl).catch(() => {});
      setCopiedKey(focusMode);
      setTimeout(() => setCopiedKey(''), 2500);
    } catch (err) {
      setError(
        err?.message || 'Could not enable public link sharing on this folder.'
      );
    } finally {
      setSharingMode('');
    }
  }

  async function handleCopy(url, key) {
    await navigator.clipboard?.writeText(url).catch(() => {});
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(''), 2000);
  }

  if (!driveToken) {
    return (
      <div className="card">
        <p style={{ margin: 0, color: 'var(--text-muted)' }}>
          Connect your Google Drive account above to browse your uploaded
          folders and generate client gallery &amp; selfie-finder links.
        </p>
      </div>
    );
  }

  return (
    <div>
      {error && <div className="alert alert-error">{error}</div>}

      <section className="card">
        <div className="card-header">
          <h2 className="card-title">Drive Folders &amp; Shareable Links</h2>
          <button
            type="button"
            className="btn btn-secondary"
            style={{ padding: '6px 12px', fontSize: '0.82rem' }}
            onClick={loadFolders}
            disabled={loadingFolders}
          >
            {loadingFolders ? 'Refreshing...' : 'Refresh Folders'}
          </button>
        </div>

        {folders.length === 0 && !loadingFolders ? (
          <p className="hint">
            No folders found in Google Drive yet. Upload images in the Upload
            tab first.
          </p>
        ) : (
          <div className="folder-pills">
            {folders.map((folder) => {
              const active = selectedFolder?.id === folder.id;
              return (
                <button
                  key={folder.id}
                  type="button"
                  className={`folder-pill ${active ? 'active' : ''}`}
                  onClick={() => setSelectedFolder(folder)}
                >
                  &#128193; {folder.name}
                </button>
              );
            })}
          </div>
        )}

        {selectedFolder && (
          <div className="share-box">
            <div className="share-box-header">
              <div>
                <div style={{ fontWeight: 600, fontSize: '0.98rem' }}>
                  {selectedFolder.name}
                </div>
                <div className="hint" style={{ marginTop: '2px' }}>
                  {loadingImages
                    ? 'Loading photos...'
                    : `${images.length} ${
                        images.length === 1 ? 'photo' : 'photos'
                      } in folder`}
                </div>
              </div>

              <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => handleGenerateLinks('gallery')}
                  disabled={Boolean(sharingMode)}
                >
                  {sharingMode === 'gallery'
                    ? 'Generating...'
                    : copiedKey === 'gallery'
                    ? 'Gallery Link Copied!'
                    : 'Generate Gallery Link'}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => handleGenerateLinks('selfie')}
                  disabled={Boolean(sharingMode)}
                >
                  {sharingMode === 'selfie'
                    ? 'Generating...'
                    : copiedKey === 'selfie'
                    ? 'Selfie Link Copied!'
                    : 'Generate Selfie-Find Link'}
                </button>
              </div>
            </div>

            {generatedLinks && (
              <div className="generated-links">
                <div className="link-row">
                  <span className="link-label">Client Gallery Link</span>
                  <input
                    type="text"
                    readOnly
                    className="input"
                    value={generatedLinks.galleryUrl}
                  />
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() =>
                      handleCopy(generatedLinks.galleryUrl, 'gallery')
                    }
                  >
                    {copiedKey === 'gallery' ? 'Copied' : 'Copy'}
                  </button>
                  <a
                    href={generatedLinks.galleryUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="btn btn-primary"
                  >
                    Open
                  </a>
                </div>

                <div className="link-row">
                  <span className="link-label">Selfie Finder Link</span>
                  <input
                    type="text"
                    readOnly
                    className="input"
                    value={generatedLinks.selfieUrl}
                  />
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() =>
                      handleCopy(generatedLinks.selfieUrl, 'selfie')
                    }
                  >
                    {copiedKey === 'selfie' ? 'Copied' : 'Copy'}
                  </button>
                  <a
                    href={generatedLinks.selfieUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="btn btn-primary"
                  >
                    Open
                  </a>
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {selectedFolder && (
        <section className="card">
          <div className="card-header">
            <h2 className="card-title">
              Folder Preview &mdash; {selectedFolder.name}
            </h2>
          </div>

          {loadingImages ? (
            <p className="hint">Loading images from Google Drive...</p>
          ) : images.length === 0 ? (
            <p className="hint">No images found in this folder yet.</p>
          ) : (
            <div className="admin-gallery-grid">
              {images.map((img) => (
                <div key={img.id} className="admin-gallery-card">
                  <DriveImage
                    fileId={img.id}
                    alt={img.name}
                    accessToken={driveToken}
                    style={{
                      width: '100%',
                      aspectRatio: '4 / 3',
                      objectFit: 'cover',
                      display: 'block',
                    }}
                  />
                  <div className="admin-gallery-meta">
                    <span title={img.name}>{img.name}</span>
                    {img.size && (
                      <small>{formatBytes(Number(img.size))}</small>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
