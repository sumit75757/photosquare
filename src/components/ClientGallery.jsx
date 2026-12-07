import { useEffect, useRef, useState } from 'react';
import { FIREBASE_API_KEY } from '../firebase';
import {
  fetchPublicDriveImageBlob,
  listPublicFolderImages,
} from '../utils/googleDrive';
import {
  extractSelfieDescriptor,
  findMatchingGalleryPhotos,
} from '../utils/faceMatcher';
import DriveImage from './DriveImage';
import '../client.css';

export default function ClientGallery({
  folderId,
  folderName,
  initialMode = 'gallery',
}) {
  const [activeTab, setActiveTab] = useState(
    initialMode === 'selfie' ? 'selfie' : 'gallery'
  );
  const [photos, setPhotos] = useState([]);
  const [loadingPhotos, setLoadingPhotos] = useState(true);
  const [error, setError] = useState('');

  const [downloadingId, setDownloadingId] = useState('');
  const [lightboxIndex, setLightboxIndex] = useState(-1);

  // Selfie Finder state
  const [selfiePreview, setSelfiePreview] = useState('');
  const [cameraOpen, setCameraOpen] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState({ current: 0, total: 0 });
  const [matchedPhotos, setMatchedPhotos] = useState(null);
  const [selfieError, setSelfieError] = useState('');

  const selfieInputRef = useRef(null);
  const videoRef = useRef(null);
  const streamRef = useRef(null);

  useEffect(() => {
    let cancelled = false;
    setLoadingPhotos(true);
    setError('');

    listPublicFolderImages(folderId, FIREBASE_API_KEY)
      .then((list) => {
        if (!cancelled) setPhotos(list);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(
            err?.message ||
              'Unable to load gallery. Please verify the share link.'
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingPhotos(false);
      });

    return () => {
      cancelled = true;
    };
  }, [folderId]);

  useEffect(() => {
    return () => {
      stopCamera();
      if (selfiePreview) URL.revokeObjectURL(selfiePreview);
    };
  }, []);

  const displayedPhotos =
    activeTab === 'selfie' && matchedPhotos !== null ? matchedPhotos : photos;

  useEffect(() => {
    if (lightboxIndex < 0) return;
    function onKeyDown(e) {
      if (e.key === 'Escape') setLightboxIndex(-1);
      if (e.key === 'ArrowRight') {
        setLightboxIndex((idx) =>
          idx < displayedPhotos.length - 1 ? idx + 1 : 0
        );
      }
      if (e.key === 'ArrowLeft') {
        setLightboxIndex((idx) =>
          idx > 0 ? idx - 1 : displayedPhotos.length - 1
        );
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightboxIndex, displayedPhotos.length]);

  function stopCamera() {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setCameraOpen(false);
  }

  async function startCamera() {
    setSelfieError('');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user' },
      });
      streamRef.current = stream;
      setCameraOpen(true);
      requestAnimationFrame(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
        }
      });
    } catch {
      setSelfieError(
        'Camera access denied or unavailable. You can upload a selfie photo instead.'
      );
    }
  }

  function captureFromCamera() {
    const video = videoRef.current;
    if (!video) return;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth || 640;
    canvas.height = video.videoHeight || 480;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    stopCamera();
    canvas.toBlob(
      (blob) => {
        if (blob) runSelfieMatch(blob);
      },
      'image/jpeg',
      0.92
    );
  }

  async function runSelfieMatch(selfieBlob) {
    if (!selfieBlob) return;
    setSelfieError('');
    setMatchedPhotos(null);

    if (selfiePreview) URL.revokeObjectURL(selfiePreview);
    setSelfiePreview(URL.createObjectURL(selfieBlob));

    if (photos.length === 0) {
      setSelfieError('There are no photos in this gallery to search.');
      return;
    }

    setScanning(true);
    setScanProgress({ current: 0, total: photos.length });

    try {
      const descriptor = await extractSelfieDescriptor(selfieBlob);
      const matches = await findMatchingGalleryPhotos({
        selfieDescriptor: descriptor,
        photos,
        apiKey: FIREBASE_API_KEY,
        onProgress: (prog) => setScanProgress(prog),
      });
      setMatchedPhotos(matches);
    } catch (err) {
      setSelfieError(err?.message || 'Could not match selfie.');
    } finally {
      setScanning(false);
    }
  }

  async function handleDownload(photo) {
    setDownloadingId(photo.id);
    try {
      const blob = await fetchPublicDriveImageBlob(photo.id, FIREBASE_API_KEY);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = photo.name || 'photo.jpg';
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      window.open(
        `https://drive.google.com/uc?export=download&id=${encodeURIComponent(
          photo.id
        )}`,
        '_blank'
      );
    } finally {
      setDownloadingId('');
    }
  }

  const lightboxPhoto =
    lightboxIndex >= 0 && lightboxIndex < displayedPhotos.length
      ? displayedPhotos[lightboxIndex]
      : null;

  return (
    <div className="client-page">
      <div className="client-container">
        <header className="client-header">
          <div>
            <div className="client-eyebrow">Photo Collection</div>
            <h1 className="client-title">{folderName || 'Shared Gallery'}</h1>
            <p className="client-subtitle">
              {loadingPhotos
                ? 'Loading collection...'
                : `${photos.length} ${
                    photos.length === 1 ? 'photograph' : 'photographs'
                  }`}
            </p>
          </div>

          <div className="client-tabs">
            <button
              type="button"
              className={`client-tab ${activeTab === 'gallery' ? 'active' : ''}`}
              onClick={() => {
                setActiveTab('gallery');
                setLightboxIndex(-1);
              }}
            >
              All Photos
            </button>
            <button
              type="button"
              className={`client-tab ${activeTab === 'selfie' ? 'active' : ''}`}
              onClick={() => {
                setActiveTab('selfie');
                setLightboxIndex(-1);
              }}
            >
              Find by Selfie
            </button>
          </div>
        </header>

        {error && <div className="client-alert">{error}</div>}

        {activeTab === 'selfie' && (
          <section className="selfie-panel">
            <div className="selfie-preview-box">
              {cameraOpen ? (
                <video ref={videoRef} autoPlay playsInline muted />
              ) : selfiePreview ? (
                <img src={selfiePreview} alt="Your selfie" />
              ) : (
                <span>Upload or capture a clear front-facing selfie</span>
              )}
            </div>

            <div>
              <h2
                style={{
                  margin: '0 0 8px',
                  fontFamily: "Georgia, 'Times New Roman', serif",
                  fontWeight: 500,
                  fontSize: '1.35rem',
                }}
              >
                Find Your Photos
              </h2>
              <p
                style={{
                  margin: '0 0 16px',
                  color: '#52525b',
                  fontSize: '0.92rem',
                  lineHeight: 1.55,
                }}
              >
                Take a quick selfie or upload a photo of yourself. Recognition
                runs privately in your browser to locate every photo you appear
                in.
              </p>

              <input
                ref={selfieInputRef}
                type="file"
                accept="image/*"
                hidden
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) runSelfieMatch(file);
                  e.target.value = '';
                }}
              />

              <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                {cameraOpen ? (
                  <>
                    <button
                      type="button"
                      className="client-btn client-btn-dark"
                      onClick={captureFromCamera}
                    >
                      Capture &amp; Search
                    </button>
                    <button
                      type="button"
                      className="client-btn"
                      onClick={stopCamera}
                    >
                      Cancel Camera
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      className="client-btn client-btn-dark"
                      onClick={() => selfieInputRef.current?.click()}
                      disabled={scanning || loadingPhotos}
                    >
                      Upload Selfie
                    </button>
                    <button
                      type="button"
                      className="client-btn"
                      onClick={startCamera}
                      disabled={scanning || loadingPhotos}
                    >
                      Use Camera
                    </button>
                  </>
                )}
              </div>

              {selfieError && (
                <div className="client-alert" style={{ marginTop: '14px', marginBottom: 0 }}>
                  {selfieError}
                </div>
              )}

              {scanning && (
                <div style={{ marginTop: '14px' }}>
                  <div style={{ fontSize: '0.84rem', color: '#52525b' }}>
                    Scanning photo {scanProgress.current} of{' '}
                    {scanProgress.total}...
                  </div>
                  <div className="client-progress-bar">
                    <div
                      className="client-progress-fill"
                      style={{
                        width: `${
                          scanProgress.total
                            ? Math.round(
                                (scanProgress.current / scanProgress.total) *
                                  100
                              )
                            : 0
                        }%`,
                      }}
                    />
                  </div>
                </div>
              )}

              {!scanning && matchedPhotos !== null && (
                <p
                  style={{
                    margin: '14px 0 0',
                    fontSize: '0.9rem',
                    color: '#18181b',
                    fontWeight: 500,
                  }}
                >
                  {matchedPhotos.length === 0
                    ? 'No matching photos found for this selfie. Try another clear front-facing photo.'
                    : `Found ${matchedPhotos.length} ${
                        matchedPhotos.length === 1 ? 'photo' : 'photos'
                      } matching your selfie.`}
                </p>
              )}
            </div>
          </section>
        )}

        {loadingPhotos ? (
          <p style={{ color: '#71717a', fontSize: '0.92rem' }}>
            Loading gallery photographs...
          </p>
        ) : activeTab === 'selfie' && matchedPhotos === null ? null : (
          <div className="client-grid">
            {displayedPhotos.map((photo, index) => (
              <article key={photo.id} className="client-photo-card">
                {typeof photo.confidence === 'number' && (
                  <span className="client-match-tag">
                    {photo.confidence}% match
                  </span>
                )}
                <div
                  className="client-photo-wrap"
                  onClick={() => setLightboxIndex(index)}
                >
                  <DriveImage
                    fileId={photo.id}
                    alt={photo.name}
                    apiKey={FIREBASE_API_KEY}
                    width={900}
                    style={{
                      width: '100%',
                      height: '100%',
                      objectFit: 'cover',
                      display: 'block',
                    }}
                  />
                </div>
                <div className="client-photo-footer">
                  <span className="client-photo-name" title={photo.name}>
                    {photo.name}
                  </span>
                  <button
                    type="button"
                    className="client-btn"
                    style={{ padding: '5px 11px', fontSize: '0.78rem' }}
                    onClick={() => handleDownload(photo)}
                    disabled={downloadingId === photo.id}
                  >
                    {downloadingId === photo.id ? 'Saving...' : 'Download'}
                  </button>
                </div>
              </article>
            ))}
          </div>
        )}
      </div>

      {lightboxPhoto && (
        <div
          className="lightbox-backdrop"
          onClick={() => setLightboxIndex(-1)}
        >
          <div
            className="lightbox-topbar"
            onClick={(e) => e.stopPropagation()}
          >
            <span style={{ fontSize: '0.9rem' }}>
              {lightboxPhoto.name} ({lightboxIndex + 1} / {displayedPhotos.length})
            </span>
            <div style={{ display: 'flex', gap: '10px' }}>
              <button
                type="button"
                className="client-btn"
                onClick={() => handleDownload(lightboxPhoto)}
                disabled={downloadingId === lightboxPhoto.id}
              >
                {downloadingId === lightboxPhoto.id ? 'Saving...' : 'Download'}
              </button>
              <button
                type="button"
                className="client-btn"
                onClick={() => setLightboxIndex(-1)}
              >
                Close
              </button>
            </div>
          </div>

          <div
            className="lightbox-stage"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className="lightbox-nav"
              onClick={() =>
                setLightboxIndex((idx) =>
                  idx > 0 ? idx - 1 : displayedPhotos.length - 1
                )
              }
              aria-label="Previous photo"
            >
              &#8249;
            </button>
            <DriveImage
              fileId={lightboxPhoto.id}
              alt={lightboxPhoto.name}
              apiKey={FIREBASE_API_KEY}
              width={1800}
              style={{
                maxWidth: '100%',
                maxHeight: '78vh',
                objectFit: 'contain',
                borderRadius: '6px',
              }}
            />
            <button
              type="button"
              className="lightbox-nav"
              onClick={() =>
                setLightboxIndex((idx) =>
                  idx < displayedPhotos.length - 1 ? idx + 1 : 0
                )
              }
              aria-label="Next photo"
            >
              &#8250;
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
