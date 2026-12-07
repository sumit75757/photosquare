import { useEffect, useMemo, useRef, useState } from 'react';
import { apiRequest, subscribeRealtime } from '../utils/api';
import { compressImageToLimit } from '../utils/compressImage';
import {
  extractSelfieDescriptor,
  findMatchingPhotosByPreviewUrl,
} from '../utils/faceMatcher';

export default function ClientGallery({
  initialEventCode = '',
  albumId = '',
  standalone = false,
  onBackToAdmin,
}) {
  const isAlbumMode = Boolean(albumId);

  const [step, setStep] = useState(isAlbumMode ? 'gallery' : 'auth'); // 'auth' | 'gallery'
  const [eventCode, setEventCode] = useState(initialEventCode);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');

  // Selfie / Camera state
  const [selfiePreviewUrl, setSelfiePreviewUrl] = useState('');
  const [selfieBlob, setSelfieBlob] = useState(null);
  const [cameraOpen, setCameraOpen] = useState(false);
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const fileInputRef = useRef(null);

  const [authLoading, setAuthLoading] = useState(false);
  const [loadingAlbum, setLoadingAlbum] = useState(isAlbumMode);
  const [error, setError] = useState('');

  // Gallery state
  const [client, setClient] = useState(null);
  const [galleryData, setGalleryData] = useState(null);
  const [localFavorites, setLocalFavorites] = useState(() => {
    if (!albumId) return {};
    try {
      return JSON.parse(localStorage.getItem(`photosquare_favs_${albumId}`) || '{}');
    } catch {
      return {};
    }
  });
  const [filterMode, setFilterMode] = useState('all'); // 'all' | 'face' | 'favorites' | 'featured'
  const [selectedAlbumId, setSelectedAlbumId] = useState('all');
  const [selectedIds, setSelectedIds] = useState(new Set());
  const [lightboxPhoto, setLightboxPhoto] = useState(null);
  const [downloadingZip, setDownloadingZip] = useState(false);
  const [visibleLimit, setVisibleLimit] = useState(60);

  // Face match state for standalone album mode
  const [faceMatchIds, setFaceMatchIds] = useState(null); // Map<photoId, confidence> | null
  const [faceScanning, setFaceScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState({ current: 0, total: 0 });

  // Client photo upload with compression
  const [clientUploading, setClientUploading] = useState(false);
  const [clientUploadProgress, setClientUploadProgress] = useState({ done: 0, total: 0 });
  const [clientUploadMsg, setClientUploadMsg] = useState('');
  const clientUploadInputRef = useRef(null);

  useEffect(() => {
    if (initialEventCode) setEventCode(initialEventCode);
  }, [initialEventCode]);

  useEffect(() => {
    return () => {
      stopCamera();
      if (selfiePreviewUrl) URL.revokeObjectURL(selfiePreviewUrl);
    };
  }, []);

  async function loadPublicAlbum(targetAlbumId) {
    setLoadingAlbum(true);
    setError('');
    try {
      const data = await apiRequest(`/public/albums/${encodeURIComponent(targetAlbumId)}`);
      setGalleryData(data);
    } catch (err) {
      setError(err.message || 'Could not load gallery.');
    } finally {
      setLoadingAlbum(false);
    }
  }

  useEffect(() => {
    if (!isAlbumMode) return;
    loadPublicAlbum(albumId);
    const unsub = subscribeRealtime(() => {
      loadPublicAlbum(albumId).catch(() => {});
    });
    return unsub;
  }, [isAlbumMode, albumId]);

  async function startCamera() {
    setError('');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 720 }, height: { ideal: 720 } },
        audio: false,
      });
      streamRef.current = stream;
      setCameraOpen(true);
      setTimeout(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
        }
      }, 60);
    } catch {
      setError('Camera permission denied or unavailable. You can upload a selfie photo instead.');
    }
  }

  function stopCamera() {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setCameraOpen(false);
  }

  function captureSelfie() {
    const video = videoRef.current;
    if (!video) return;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth || 640;
    canvas.height = video.videoHeight || 640;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(
      (blob) => {
        if (blob) {
          if (selfiePreviewUrl) URL.revokeObjectURL(selfiePreviewUrl);
          setSelfieBlob(blob);
          setSelfiePreviewUrl(URL.createObjectURL(blob));
          stopCamera();
          if (isAlbumMode) runAlbumFaceMatch(blob);
        }
      },
      'image/jpeg',
      0.92
    );
  }

  function handleSelfieFile(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    if (selfiePreviewUrl) URL.revokeObjectURL(selfiePreviewUrl);
    setSelfieBlob(file);
    setSelfiePreviewUrl(URL.createObjectURL(file));
    stopCamera();
    if (isAlbumMode) runAlbumFaceMatch(file);
  }

  async function runAlbumFaceMatch(blobToMatch) {
    const targetBlob = blobToMatch || selfieBlob;
    if (!targetBlob || !albumId) return;

    setFaceScanning(true);
    setError('');
    setScanProgress({ current: 0, total: 0 });

    try {
      const desc = await extractSelfieDescriptor(targetBlob);
      const serverRes = await apiRequest(`/public/albums/${encodeURIComponent(albumId)}/face-match`, {
        method: 'POST',
        body: JSON.stringify({ faceDescriptor: Array.from(desc) }),
      });

      let matches = serverRes.matches || [];
      if (serverRes.needsClientScan) {
        const allPhotos = galleryData?.photos || [];
        matches = await findMatchingPhotosByPreviewUrl({
          selfieDescriptor: desc,
          photos: allPhotos,
          onProgress: (p) => setScanProgress(p),
        });
      }

      const map = {};
      for (const m of matches) {
        map[m.photoId] = m.confidence;
      }
      setFaceMatchIds(map);
      setFilterMode('face');
      setVisibleLimit(60);
    } catch (err) {
      setError(err.message || 'Face matching failed.');
    } finally {
      setFaceScanning(false);
    }
  }

  async function loadGallery(clientId) {
    const data = await apiRequest(`/clients/${clientId}/gallery`);
    setGalleryData(data);
  }

  async function handleEnterGallery(e) {
    e.preventDefault();
    setError('');
    if (!eventCode.trim()) {
      setError('Please enter your Event Code.');
      return;
    }
    if (!phone.trim() && !email.trim()) {
      setError('Please enter your phone number or email.');
      return;
    }

    setAuthLoading(true);
    try {
      let faceDescriptor = [];
      if (selfieBlob) {
        const desc = await extractSelfieDescriptor(selfieBlob);
        faceDescriptor = Array.from(desc);
      }

      const res = await apiRequest('/clients/auth', {
        method: 'POST',
        body: JSON.stringify({
          eventCode: eventCode.trim(),
          name: name.trim() || 'Guest',
          phone: phone.trim(),
          email: email.trim(),
          faceDescriptor,
        }),
      });

      setClient(res.client);
      await loadGallery(res.client.id);
      setStep('gallery');
    } catch (err) {
      setError(err.message || 'Could not open gallery.');
    } finally {
      setAuthLoading(false);
    }
  }

  useEffect(() => {
    if (isAlbumMode || step !== 'gallery' || !client?.id) return;
    const unsub = subscribeRealtime(() => {
      loadGallery(client.id).catch(() => {});
    });
    return unsub;
  }, [isAlbumMode, step, client?.id]);

  async function handleClientFilesSelected(e) {
    const files = Array.from(e.target.files || []).filter((f) => f.type.startsWith('image/'));
    e.target.value = '';
    if (files.length === 0 || !albumId) return;

    setClientUploading(true);
    setClientUploadMsg('');
    setError('');
    setClientUploadProgress({ done: 0, total: files.length });

    try {
      // 1. Compress in parallel (5 workers, max ~400 KB per image)
      const compressedFiles = new Array(files.length);
      let compCursor = 0;

      async function compressWorker() {
        while (compCursor < files.length) {
          const idx = compCursor++;
          const res = await compressImageToLimit(files[idx], 400 * 1024);
          compressedFiles[idx] = new File([res.blob], res.fileName, { type: 'image/jpeg' });
        }
      }

      await Promise.all(
        Array.from({ length: Math.min(5, files.length) }, compressWorker)
      );

      // 2. Upload compressed images in parallel chunks of 4
      const chunks = [];
      for (let i = 0; i < compressedFiles.length; i += 4) {
        chunks.push(compressedFiles.slice(i, i + 4));
      }

      let done = 0;
      let upCursor = 0;

      async function uploadWorker() {
        while (upCursor < chunks.length) {
          const batch = chunks[upCursor++];
          const fd = new FormData();
          batch.forEach((f) => fd.append('files', f));
          await apiRequest(`/public/albums/${encodeURIComponent(albumId)}/upload`, {
            method: 'POST',
            body: fd,
          });
          done += batch.length;
          setClientUploadProgress({ done, total: files.length });
        }
      }

      await Promise.all(
        Array.from({ length: Math.min(4, chunks.length) }, uploadWorker)
      );

      setClientUploadMsg(`Uploaded ${files.length} compressed photo(s) to the gallery!`);
      await loadPublicAlbum(albumId);
    } catch (err) {
      setError(err.message || 'Client upload failed.');
    } finally {
      setClientUploading(false);
    }
  }

  async function handleToggleFavorite(photoId) {
    if (isAlbumMode) {
      setLocalFavorites((prev) => {
        const next = { ...prev };
        if (next[photoId]) delete next[photoId];
        else next[photoId] = true;
        localStorage.setItem(`photosquare_favs_${albumId}`, JSON.stringify(next));
        return next;
      });
      return;
    }
    if (!client || !galleryData?.event) return;
    try {
      await apiRequest('/favorites/toggle', {
        method: 'POST',
        body: JSON.stringify({
          eventId: galleryData.event.id,
          clientId: client.id,
          photoId,
        }),
      });
      await loadGallery(client.id);
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleFlagNotMe(photoId) {
    if (!client) return;
    try {
      await apiRequest(`/photos/${photoId}/flag`, {
        method: 'POST',
        body: JSON.stringify({
          clientId: client.id,
          reason: "This isn't me",
        }),
      });
      if (lightboxPhoto?.id === photoId) setLightboxPhoto(null);
      await loadGallery(client.id);
    } catch (err) {
      setError(err.message);
    }
  }

  function toggleSelect(photoId) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(photoId)) next.delete(photoId);
      else next.add(photoId);
      return next;
    });
  }

  async function handleDownloadZip(idsToDownload) {
    if (!galleryData?.event) return;
    setDownloadingZip(true);
    setError('');
    try {
      const res = await fetch(`/api/events/${galleryData.event.id}/download-zip`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: client?.id || undefined,
          albumId: isAlbumMode ? albumId : undefined,
          photoIds: idsToDownload,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || 'Failed to download ZIP.');
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${galleryData.event.name.replace(/\s+/g, '_')}_photos.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err.message);
    } finally {
      setDownloadingZip(false);
    }
  }

  function handleSharePhoto() {
    const shareUrl = window.location.href;
    const text = `Check out photos from ${galleryData?.event?.name || 'our event'}!`;
    if (navigator.share) {
      navigator.share({ title: galleryData?.event?.name, text, url: shareUrl }).catch(() => {});
    } else {
      window.open(
        `https://wa.me/?text=${encodeURIComponent(`${text} ${shareUrl}`)}`,
        '_blank',
        'noopener,noreferrer'
      );
    }
  }

  const photos = galleryData?.photos || [];
  const albums = galleryData?.albums || (galleryData?.album ? [galleryData.album] : []);
  const favorites = isAlbumMode ? localFavorites : galleryData?.favorites || {};
  const studio = galleryData?.studio || {};
  const eventInfo = galleryData?.event || {};
  const albumInfo = galleryData?.album || null;

  const displayedPhotos = useMemo(() => {
    let list = photos;
    if (!isAlbumMode && selectedAlbumId !== 'all') {
      list = list.filter((p) => p.albumId === selectedAlbumId);
    }
    if (filterMode === 'face' && faceMatchIds) {
      return list
        .filter((p) => faceMatchIds[p.id] !== undefined)
        .sort((a, b) => (faceMatchIds[b.id] || 0) - (faceMatchIds[a.id] || 0));
    }
    if (filterMode === 'favorites') return list.filter((p) => favorites[p.id]);
    if (filterMode === 'featured') return list.filter((p) => p.isFeatured);
    return list;
  }, [photos, favorites, filterMode, selectedAlbumId, isAlbumMode, faceMatchIds]);

  if (!isAlbumMode && step === 'auth') {
    return (
      <div className="client-auth-wrap">
        <div className="card client-auth-card">
          <div className="row between" style={{ marginBottom: 10 }}>
            <h2 style={{ margin: 0 }}>Private Client Gallery</h2>
            {!standalone && onBackToAdmin && (
              <button type="button" className="btn btn-sm" onClick={onBackToAdmin}>
                Studio Login
              </button>
            )}
          </div>
          <p className="muted" style={{ marginTop: 0 }}>
            Enter your event code and take or upload a quick selfie to unlock your personal photos.
          </p>

          {error && <div className="alert alert-error">{error}</div>}

          <form onSubmit={handleEnterGallery} className="stack">
            <input
              className="input"
              placeholder="Event Code (e.g. RIYA-4821)"
              value={eventCode}
              onChange={(e) => setEventCode(e.target.value.toUpperCase())}
              required
            />
            <input
              className="input"
              placeholder="Your Name"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <div className="row gap-sm">
              <input
                className="input"
                placeholder="Phone (+91...)"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
              />
              <input
                className="input"
                type="email"
                placeholder="Email (optional)"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>

            <div className="selfie-box">
              {cameraOpen ? (
                <div className="stack" style={{ alignItems: 'center' }}>
                  <video ref={videoRef} autoPlay playsInline muted className="selfie-video" />
                  <div className="row gap-sm">
                    <button type="button" className="btn btn-primary" onClick={captureSelfie}>
                      Capture Selfie
                    </button>
                    <button type="button" className="btn btn-secondary" onClick={stopCamera}>
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <div className="stack" style={{ alignItems: 'center' }}>
                  {selfiePreviewUrl && (
                    <img src={selfiePreviewUrl} alt="Your selfie" className="selfie-preview" />
                  )}
                  <div className="row gap-sm">
                    <button type="button" className="btn btn-secondary" onClick={startCamera}>
                      {selfiePreviewUrl ? 'Retake Live Selfie' : 'Take Live Selfie'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => fileInputRef.current?.click()}
                    >
                      Upload Selfie Photo
                    </button>
                  </div>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    hidden
                    onChange={handleSelfieFile}
                  />
                </div>
              )}
            </div>

            <button type="submit" className="btn btn-primary" disabled={authLoading}>
              {authLoading ? 'Matching Your Face...' : 'Find My Photos'}
            </button>
          </form>
        </div>
      </div>
    );
  }

  return (
    <div
      className="client-gallery-shell"
      style={{ '--brand-primary': studio.primaryColor || '#4f46e5' }}
    >
      <header className="client-hero">
        <div>
          <span className="badge" style={{ background: 'rgba(255,255,255,0.2)', color: '#fff' }}>
            {studio.name || 'Apt Aura Photography'}
          </span>
          <h1 style={{ margin: '8px 0 4px' }}>
            {albumInfo ? `${eventInfo.name || 'Gallery'} — ${albumInfo.name}` : eventInfo.name}
          </h1>
          <p style={{ margin: 0, opacity: 0.9 }}>
            {eventInfo.date} {eventInfo.location ? `· ${eventInfo.location}` : ''}
            {client?.name ? ` · Welcome, ${client.name}` : ''}
          </p>
        </div>
        <div className="row gap-sm" style={{ flexWrap: 'wrap' }}>
          {isAlbumMode && (
            <>
              <button
                type="button"
                className="btn btn-primary"
                disabled={clientUploading}
                onClick={() => clientUploadInputRef.current?.click()}
              >
                {clientUploading
                  ? `Uploading ${clientUploadProgress.done}/${clientUploadProgress.total}...`
                  : '+ Upload Photos'}
              </button>
              <input
                ref={clientUploadInputRef}
                type="file"
                multiple
                accept="image/*"
                hidden
                onChange={handleClientFilesSelected}
              />
            </>
          )}
          {albumInfo?.driveShareUrl && (
            <a
              href={albumInfo.driveShareUrl}
              target="_blank"
              rel="noreferrer"
              className="btn btn-secondary"
            >
              Open in Google Drive ↗
            </a>
          )}
          {!isAlbumMode && (
            <button type="button" className="btn btn-secondary" onClick={() => setStep('auth')}>
              Switch Account / Selfie
            </button>
          )}
          {!standalone && onBackToAdmin && (
            <button type="button" className="btn btn-secondary" onClick={onBackToAdmin}>
              Admin View
            </button>
          )}
        </div>
      </header>

      {error && <div className="alert alert-error">{error}</div>}
      {clientUploadMsg && <div className="alert alert-success">{clientUploadMsg}</div>}
      {loadingAlbum && <div className="card muted">Loading gallery photos...</div>}

      {/* Standalone Album Face-Match Bar (No input fields — instant camera or selfie upload) */}
      {isAlbumMode && !loadingAlbum && photos.length > 0 && (
        <div className="card" style={{ padding: '16px 20px' }}>
          <div className="row between" style={{ flexWrap: 'wrap', gap: 12 }}>
            <div className="row gap-sm" style={{ alignItems: 'center' }}>
              {selfiePreviewUrl && (
                <img
                  src={selfiePreviewUrl}
                  alt="Selfie"
                  style={{ width: 46, height: 46, borderRadius: '50%', objectFit: 'cover' }}
                />
              )}
              <div>
                <strong style={{ display: 'block', fontSize: 14 }}>Find My Face in This Album</strong>
                <span className="muted" style={{ fontSize: 12 }}>
                  {faceScanning
                    ? scanProgress.total > 0
                      ? `Scanning photos (${scanProgress.current}/${scanProgress.total})...`
                      : 'Matching your face...'
                    : faceMatchIds
                      ? `Found ${Object.keys(faceMatchIds).length} photo(s) matching your face`
                      : 'Take or upload a selfie to filter only photos with your face'}
                </span>
              </div>
            </div>

            <div className="row gap-xs" style={{ flexWrap: 'wrap' }}>
              {cameraOpen ? (
                <div className="row gap-xs">
                  <video
                    ref={videoRef}
                    autoPlay
                    playsInline
                    muted
                    style={{ width: 72, height: 72, borderRadius: '50%', objectFit: 'cover' }}
                  />
                  <button type="button" className="btn btn-primary btn-sm" onClick={captureSelfie}>
                    Capture
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={stopCamera}>
                    Cancel
                  </button>
                </div>
              ) : (
                <>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={faceScanning}
                    onClick={startCamera}
                  >
                    Take Live Selfie
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={faceScanning}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    Upload Selfie
                  </button>
                  {faceMatchIds && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        setFaceMatchIds(null);
                        setFilterMode('all');
                      }}
                    >
                      Show All Photos
                    </button>
                  )}
                </>
              )}
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                hidden
                onChange={handleSelfieFile}
              />
            </div>
          </div>
        </div>
      )}

      {!isAlbumMode && albums.length > 0 && (
        <div className="card" style={{ padding: '14px 18px' }}>
          <div className="row between" style={{ flexWrap: 'wrap', gap: 10 }}>
            <div className="row gap-xs" style={{ flexWrap: 'wrap' }}>
              <strong style={{ fontSize: 13, marginRight: 6 }}>Albums:</strong>
              <button
                type="button"
                className={`tab-btn ${selectedAlbumId === 'all' ? 'active' : ''}`}
                onClick={() => setSelectedAlbumId('all')}
              >
                All Albums
              </button>
              {albums.map((alb) => (
                <button
                  key={alb.id}
                  type="button"
                  className={`tab-btn ${selectedAlbumId === alb.id ? 'active' : ''}`}
                  onClick={() => setSelectedAlbumId(alb.id)}
                >
                  {alb.name}
                </button>
              ))}
            </div>

            <div className="row gap-xs" style={{ flexWrap: 'wrap' }}>
              {albums
                .filter((alb) => alb.driveShareUrl)
                .map((alb) => (
                  <a
                    key={`drive-${alb.id}`}
                    href={alb.driveShareUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="btn btn-sm btn-secondary"
                  >
                    Open {alb.name} in Drive ↗
                  </a>
                ))}
            </div>
          </div>
        </div>
      )}

      <div className="row between" style={{ margin: '4px 0', flexWrap: 'wrap', gap: 10 }}>
        <div className="row gap-sm" style={{ flexWrap: 'wrap' }}>
          <button
            type="button"
            className={`tab-btn ${filterMode === 'all' ? 'active' : ''}`}
            onClick={() => setFilterMode('all')}
          >
            All Photos ({photos.length})
          </button>
          {faceMatchIds && (
            <button
              type="button"
              className={`tab-btn ${filterMode === 'face' ? 'active' : ''}`}
              onClick={() => setFilterMode('face')}
            >
              My Face Matches ({Object.keys(faceMatchIds).length})
            </button>
          )}
          <button
            type="button"
            className={`tab-btn ${filterMode === 'favorites' ? 'active' : ''}`}
            onClick={() => setFilterMode('favorites')}
          >
            Favorites ({Object.keys(favorites).length})
          </button>
          <button
            type="button"
            className={`tab-btn ${filterMode === 'featured' ? 'active' : ''}`}
            onClick={() => setFilterMode('featured')}
          >
            Featured
          </button>
        </div>

        <div className="row gap-sm" style={{ flexWrap: 'wrap' }}>
          {selectedIds.size > 0 && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={!eventInfo.releasedForDownload || downloadingZip}
              onClick={() => handleDownloadZip(Array.from(selectedIds))}
            >
              Download Selected ({selectedIds.size}) ZIP
            </button>
          )}
          <button
            type="button"
            className="btn btn-secondary"
            disabled={!eventInfo.releasedForDownload || photos.length === 0 || downloadingZip}
            onClick={() => handleDownloadZip([])}
          >
            {eventInfo.releasedForDownload
              ? downloadingZip
                ? 'Preparing ZIP...'
                : 'Download All (ZIP)'
              : 'Originals Locked Until Release'}
          </button>
        </div>
      </div>

      {displayedPhotos.length === 0 && !loadingAlbum ? (
        <div className="card">
          <p className="muted">No photos in this view yet.</p>
        </div>
      ) : (
        <>
          <div className="photo-grid">
            {displayedPhotos.slice(0, visibleLimit).map((photo) => {
              const isFav = Boolean(favorites[photo.id]);
              const isSelected = selectedIds.has(photo.id);
              const faceConf = faceMatchIds?.[photo.id];
              return (
                <div key={photo.id} className="photo-card">
                  <div className="photo-thumb-wrap" onClick={() => setLightboxPhoto(photo)}>
                    <img src={photo.previewUrl} alt={photo.originalName} loading="lazy" />
                    <input
                      type="checkbox"
                      className="select-check"
                      checked={isSelected}
                      onClick={(e) => e.stopPropagation()}
                      onChange={() => toggleSelect(photo.id)}
                    />
                    {faceConf !== undefined && (
                      <span
                        className="badge badge-success"
                        style={{ position: 'absolute', bottom: 8, right: 8 }}
                      >
                        {faceConf}% Match
                      </span>
                    )}
                  </div>
                  <div className="photo-meta row between">
                    <button
                      type="button"
                      className={`btn btn-xs ${isFav ? 'btn-primary' : ''}`}
                      onClick={() => handleToggleFavorite(photo.id)}
                    >
                      {isFav ? '♥ Saved' : '♡ Favorite'}
                    </button>
                    <div className="row gap-xs">
                      <button
                        type="button"
                        className="btn btn-xs"
                        onClick={handleSharePhoto}
                      >
                        Share
                      </button>
                      {eventInfo.releasedForDownload && (
                        <a
                          className="btn btn-xs"
                          href={photo.downloadUrl}
                          download={photo.originalName}
                        >
                          Download
                        </a>
                      )}
                      {!isAlbumMode && !photo.isPublicEventPhoto && (
                        <button
                          type="button"
                          className="btn btn-xs"
                          title="Flag incorrect face match"
                          onClick={() => handleFlagNotMe(photo.id)}
                        >
                          Not me
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
          {displayedPhotos.length > visibleLimit && (
            <div style={{ textAlign: 'center', marginTop: 18 }}>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setVisibleLimit((n) => n + 60)}
              >
                Load More ({displayedPhotos.length - visibleLimit} remaining)
              </button>
            </div>
          )}
        </>
      )}

      {lightboxPhoto && (
        <div className="lightbox-backdrop" onClick={() => setLightboxPhoto(null)}>
          <div className="lightbox-content" onClick={(e) => e.stopPropagation()}>
            <img src={lightboxPhoto.previewUrl} alt={lightboxPhoto.originalName} />
            <div className="row between" style={{ marginTop: 10 }}>
              <span style={{ color: '#fff', fontSize: 13 }}>
                {lightboxPhoto.originalName}
                {lightboxPhoto.matchConfidence
                  ? ` · Match ${lightboxPhoto.matchConfidence}%`
                  : ''}
              </span>
              <div className="row gap-sm">
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => handleToggleFavorite(lightboxPhoto.id)}
                >
                  {favorites[lightboxPhoto.id] ? '♥ Favorited' : '♡ Favorite'}
                </button>
                {!isAlbumMode && !lightboxPhoto.isPublicEventPhoto && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => handleFlagNotMe(lightboxPhoto.id)}
                  >
                    This isn&apos;t me
                  </button>
                )}
                {eventInfo.releasedForDownload && (
                  <a
                    className="btn btn-primary btn-sm"
                    href={lightboxPhoto.downloadUrl}
                    download={lightboxPhoto.originalName}
                  >
                    Download Full-Res
                  </a>
                )}
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setLightboxPhoto(null)}
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
