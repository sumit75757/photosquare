import { useEffect, useRef, useState } from 'react';
import {
  auth,
  getStoredDriveToken,
  onAuthStateChanged,
  signInWithGoogleDrive,
  signOutGoogle,
} from './firebase';
import {
  compressImageToLimit,
  formatBytes,
  ONE_MB_BYTES,
} from './utils/compressImage';
import {
  findOrCreateFolderPath,
  listFolderFileNames,
  uploadFileToDrive,
} from './utils/googleDrive';
import AdminGallery from './components/AdminGallery';
import ClientGallery from './components/ClientGallery';

const COMPRESSION_CONCURRENCY = 5;
const UPLOAD_CONCURRENCY = 5;

function GoogleIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
      />
      <path
        fill="#34A853"
        d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24Z"
      />
      <path
        fill="#FBBC05"
        d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14Z"
      />
      <path
        fill="#EA4335"
        d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96Z"
      />
    </svg>
  );
}

function createItemId() {
  return `${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

function formatDuration(ms) {
  if (!ms || ms < 0) return '0s';
  const totalSec = Math.ceil(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return `${mins}m ${secs}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m`;
}

export default function App() {
  const params = new URLSearchParams(window.location.search);
  const clientMode = params.get('mode');
  const clientFolderId = params.get('folderId');
  const clientFolderName = params.get('name') || 'Shared Gallery';

  if (
    (clientMode === 'gallery' || clientMode === 'selfie') &&
    clientFolderId
  ) {
    return (
      <ClientGallery
        folderId={clientFolderId}
        folderName={clientFolderName}
        initialMode={clientMode}
      />
    );
  }

  return <AdminApp />;
}

function AdminApp() {
  const [adminTab, setAdminTab] = useState('upload');
  const [user, setUser] = useState(null);
  const [driveToken, setDriveToken] = useState(() => getStoredDriveToken());
  const [authLoading, setAuthLoading] = useState(false);

  const [folderName, setFolderName] = useState('Compressed Images');
  const [dragging, setDragging] = useState(false);
  const [items, setItems] = useState([]);

  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [isUploadPaused, setIsUploadPaused] = useState(false);

  const [batchStartTime, setBatchStartTime] = useState(null);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const [errorMsg, setErrorMsg] = useState('');
  const [uploads, setUploads] = useState([]);

  const fileInputRef = useRef(null);
  const previewUrlsRef = useRef(new Set());
  const folderNameRef = useRef(folderName);
  const driveTokenRef = useRef(driveToken);
  const itemsRef = useRef(items);
  const isOnlineRef = useRef(isOnline);
  const isUploadPausedRef = useRef(isUploadPaused);

  // Shared folder resolution cache so concurrent uploads reuse the same folder ID
  const folderPromiseCacheRef = useRef(new Map());

  // Concurrency queues for simultaneous compression (5) & immediate upload (5)
  const compressionQueueRef = useRef([]);
  const activeCompressionsRef = useRef(0);
  const uploadQueueRef = useRef([]);
  const activeUploadsRef = useRef(0);

  useEffect(() => {
    folderNameRef.current = folderName;
  }, [folderName]);

  useEffect(() => {
    driveTokenRef.current = driveToken;
  }, [driveToken]);

  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  useEffect(() => {
    isOnlineRef.current = isOnline;
  }, [isOnline]);

  useEffect(() => {
    isUploadPausedRef.current = isUploadPaused;
  }, [isUploadPaused]);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (firebaseUser) => {
      setUser(firebaseUser);
      if (!firebaseUser) {
        setDriveToken(null);
        driveTokenRef.current = null;
      } else {
        const stored = getStoredDriveToken();
        setDriveToken(stored);
        driveTokenRef.current = stored;
      }
    });
    return () => unsub();
  }, []);

  useEffect(() => {
    const urls = previewUrlsRef.current;
    return () => {
      urls.forEach((url) => URL.revokeObjectURL(url));
      urls.clear();
    };
  }, []);

  // Listen for browser online / offline events to auto-pause & auto-resume uploads
  useEffect(() => {
    function handleOnline() {
      isOnlineRef.current = true;
      setIsOnline(true);
      if (!isUploadPausedRef.current) {
        enqueueAllReadyItems();
        pumpUploadQueue();
      }
    }

    function handleOffline() {
      isOnlineRef.current = false;
      setIsOnline(false);
    }

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  const queuedCount = items.filter((i) => i.status === 'queued').length;
  const compressingCount = items.filter(
    (i) => i.status === 'compressing'
  ).length;
  const uploadingCount = items.filter((i) => i.status === 'uploading').length;
  const uploadedCount = items.filter((i) => i.status === 'uploaded').length;
  const skippedCount = items.filter((i) => i.status === 'skipped').length;
  const readyCount = items.filter(
    (i) => i.status === 'ready' && i.compressedResult
  ).length;
  const failedCount = items.filter(
    (i) => i.status === 'error' && i.compressedResult
  ).length;

  const isPipelineBusy =
    queuedCount > 0 || compressingCount > 0 || uploadingCount > 0;

  // Tick every second while work is active or items are waiting to upload
  useEffect(() => {
    if (!batchStartTime) return;
    const allDone =
      items.length > 0 &&
      queuedCount === 0 &&
      compressingCount === 0 &&
      uploadingCount === 0 &&
      readyCount === 0;
    if (allDone) return;

    const timer = setInterval(() => {
      setNowTick(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [
    batchStartTime,
    items.length,
    queuedCount,
    compressingCount,
    uploadingCount,
    readyCount,
  ]);

  async function handleGoogleLogin() {
    setErrorMsg('');
    setAuthLoading(true);
    try {
      const { user: signedInUser, accessToken } = await signInWithGoogleDrive();
      setUser(signedInUser);
      setDriveToken(accessToken);
      driveTokenRef.current = accessToken;

      if (isOnlineRef.current && !isUploadPausedRef.current) {
        enqueueAllReadyItems();
        pumpUploadQueue();
      }
    } catch (err) {
      setErrorMsg(err?.message || 'Google sign-in failed.');
    } finally {
      setAuthLoading(false);
    }
  }

  async function handleSignOut() {
    setErrorMsg('');
    await signOutGoogle();
    setUser(null);
    setDriveToken(null);
    driveTokenRef.current = null;
    folderPromiseCacheRef.current.clear();
  }

  function updateItem(id, patch) {
    setItems((prev) =>
      prev.map((item) => (item.id === id ? { ...item, ...patch } : item))
    );
  }

  function getOrCreateFolderInfo(activeToken, targetFolderName) {
    const trimmed = targetFolderName.trim();
    const cacheKey = `${activeToken.slice(-12)}::${trimmed}`;
    if (!folderPromiseCacheRef.current.has(cacheKey)) {
      const promise = (async () => {
        const folderId = trimmed
          ? await findOrCreateFolderPath(activeToken, trimmed)
          : null;
        const existingNames = await listFolderFileNames(activeToken, folderId);
        return { folderId, existingNames };
      })().catch((err) => {
        folderPromiseCacheRef.current.delete(cacheKey);
        throw err;
      });
      folderPromiseCacheRef.current.set(cacheKey, promise);
    }
    return folderPromiseCacheRef.current.get(cacheKey);
  }

  function enqueueAllReadyItems() {
    const existingIds = new Set(uploadQueueRef.current.map((t) => t.id));
    const readyItems = itemsRef.current.filter(
      (i) => i.status === 'ready' && i.compressedResult && !existingIds.has(i.id)
    );
    for (const item of readyItems) {
      uploadQueueRef.current.push({
        id: item.id,
        compressedResult: item.compressedResult,
        fileName: item.fileName,
        targetFolder: folderNameRef.current,
      });
    }
  }

  function pumpUploadQueue() {
    if (!isOnlineRef.current || isUploadPausedRef.current) {
      return;
    }

    while (
      activeUploadsRef.current < UPLOAD_CONCURRENCY &&
      uploadQueueRef.current.length > 0
    ) {
      if (!isOnlineRef.current || isUploadPausedRef.current) {
        break;
      }
      const task = uploadQueueRef.current.shift();
      activeUploadsRef.current += 1;
      runSingleUpload(task).finally(() => {
        activeUploadsRef.current -= 1;
        pumpUploadQueue();
      });
    }
  }

  async function runSingleUpload({ id, compressedResult, fileName, targetFolder }) {
    const activeToken = driveTokenRef.current || getStoredDriveToken();
    if (!activeToken) {
      updateItem(id, {
        status: 'ready',
        error: 'Connect Google Drive to upload.',
      });
      return;
    }

    if (!isOnlineRef.current || isUploadPausedRef.current) {
      updateItem(id, { status: 'ready', progress: 0 });
      return;
    }

    updateItem(id, { status: 'uploading', progress: 0, error: '' });

    try {
      const { folderId, existingNames } = await getOrCreateFolderInfo(
        activeToken,
        targetFolder
      );
      const finalFileName = fileName.trim() || compressedResult.fileName;
      const normalizedName = finalFileName.toLowerCase();

      if (existingNames.has(normalizedName)) {
        updateItem(id, {
          status: 'skipped',
          progress: 100,
          error: '',
        });
        return;
      }

      // Reserve filename so duplicate files in the same batch are also skipped
      existingNames.add(normalizedName);

      const uploaded = await uploadFileToDrive({
        accessToken: activeToken,
        fileBlob: compressedResult.blob,
        fileName: finalFileName,
        folderId,
        onProgress: (pct) => updateItem(id, { progress: pct }),
      });

      const record = {
        id: uploaded.id,
        name: uploaded.name,
        folder: targetFolder.trim() || 'My Drive (Root)',
        size: compressedResult.compressedSize,
        webViewLink:
          uploaded.webViewLink ||
          `https://drive.google.com/file/d/${uploaded.id}/view`,
        uploadedAt: new Date().toLocaleTimeString(),
      };

      updateItem(id, {
        status: 'uploaded',
        progress: 100,
        uploadedData: record,
      });

      setUploads((prev) => [record, ...prev]);
    } catch (err) {
      const msg = err?.message || 'Upload failed.';
      const isNetErr =
        Boolean(err?.isNetworkError) ||
        !navigator.onLine ||
        msg.toLowerCase().includes('network error') ||
        msg.toLowerCase().includes('failed to fetch');

      if (isNetErr) {
        if (!navigator.onLine) {
          isOnlineRef.current = false;
          setIsOnline(false);
        }
        // Keep item ready so it automatically resumes when internet is back
        updateItem(id, {
          status: 'ready',
          progress: 0,
          error: 'Waiting for internet connection...',
        });
        return;
      }

      updateItem(id, { status: 'error', error: msg });
      if (
        msg.toLowerCase().includes('invalid credentials') ||
        msg.includes('401')
      ) {
        setDriveToken(null);
        driveTokenRef.current = null;
        setErrorMsg(
          'Google Drive token expired. Please click "Connect Google Drive" and try again.'
        );
      }
    }
  }

  function enqueueUpload(task) {
    uploadQueueRef.current.push(task);
    pumpUploadQueue();
  }

  function pumpCompressionQueue() {
    while (
      activeCompressionsRef.current < COMPRESSION_CONCURRENCY &&
      compressionQueueRef.current.length > 0
    ) {
      const entry = compressionQueueRef.current.shift();
      activeCompressionsRef.current += 1;
      runSingleCompression(entry).finally(() => {
        activeCompressionsRef.current -= 1;
        // Immediately pull the next uncompressed image into compression
        pumpCompressionQueue();
      });
    }
  }

  async function runSingleCompression(entry) {
    updateItem(entry.id, { status: 'compressing', error: '' });

    try {
      const result = await compressImageToLimit(
        entry.originalFile,
        ONE_MB_BYTES
      );
      const previewUrl = URL.createObjectURL(result.blob);
      previewUrlsRef.current.add(previewUrl);

      const hasToken = Boolean(driveTokenRef.current || getStoredDriveToken());
      const canUploadNow =
        hasToken && isOnlineRef.current && !isUploadPausedRef.current;

      updateItem(entry.id, {
        status: canUploadNow ? 'uploading' : 'ready',
        compressedResult: result,
        previewUrl,
        fileName: result.fileName,
      });

      // Immediately queue upload; if offline or paused, it stays 'ready' until resumed
      if (hasToken) {
        enqueueUpload({
          id: entry.id,
          compressedResult: result,
          fileName: result.fileName,
          targetFolder: folderNameRef.current,
        });
      }
    } catch (err) {
      updateItem(entry.id, {
        status: 'error',
        error: err?.message || 'Compression failed.',
      });
    }
  }

  function handleFilesSelected(fileList) {
    const files = Array.from(fileList || []).filter((f) =>
      f.type.startsWith('image/')
    );
    if (files.length === 0) {
      if (fileList && fileList.length > 0) {
        setErrorMsg('Please select valid image files (JPG, PNG, WebP, GIF).');
      }
      return;
    }

    setErrorMsg('');

    const now = Date.now();
    if (!batchStartTime || items.length === 0 || uploadedCount === items.length) {
      setBatchStartTime(now);
      setNowTick(now);
    }

    const newEntries = files.map((file) => ({
      id: createItemId(),
      originalFile: file,
      status: 'queued',
      compressedResult: null,
      previewUrl: '',
      fileName: file.name,
      progress: 0,
      error: '',
      uploadedData: null,
    }));

    setItems((prev) => [...prev, ...newEntries]);

    // Push all selected images into the 5-slot compression pool (runs even if offline)
    compressionQueueRef.current.push(...newEntries);
    pumpCompressionQueue();
  }

  function handleDrop(e) {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer?.files?.length) {
      handleFilesSelected(e.dataTransfer.files);
    }
  }

  function handleRemoveItem(id) {
    compressionQueueRef.current = compressionQueueRef.current.filter(
      (i) => i.id !== id
    );
    uploadQueueRef.current = uploadQueueRef.current.filter((i) => i.id !== id);

    setItems((prev) => {
      const target = prev.find((i) => i.id === id);
      if (target?.previewUrl) {
        URL.revokeObjectURL(target.previewUrl);
        previewUrlsRef.current.delete(target.previewUrl);
      }
      return prev.filter((i) => i.id !== id);
    });
  }

  function handleClearAll() {
    compressionQueueRef.current = [];
    uploadQueueRef.current = [];
    setItems((prev) => {
      prev.forEach((item) => {
        if (item.previewUrl) {
          URL.revokeObjectURL(item.previewUrl);
          previewUrlsRef.current.delete(item.previewUrl);
        }
      });
      return [];
    });
    setBatchStartTime(null);
  }

  function handlePauseUploads() {
    isUploadPausedRef.current = true;
    setIsUploadPaused(true);
  }

  function handleResumeUploads() {
    isUploadPausedRef.current = false;
    setIsUploadPaused(false);
    if (isOnlineRef.current) {
      enqueueAllReadyItems();
      pumpUploadQueue();
    }
  }

  function handleDownloadCompressed(item) {
    if (!item.compressedResult) return;
    const url = URL.createObjectURL(item.compressedResult.blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = item.fileName.trim() || item.compressedResult.fileName;
    a.click();
    URL.revokeObjectURL(url);
  }

  function handleUploadRemaining() {
    const activeToken = driveTokenRef.current || getStoredDriveToken();
    if (!activeToken) {
      setErrorMsg(
        'Your Google Drive session is not connected. Click "Connect Google Drive" above first.'
      );
      return;
    }

    if (isUploadPausedRef.current) {
      isUploadPausedRef.current = false;
      setIsUploadPaused(false);
    }

    const pending = items.filter(
      (i) =>
        (i.status === 'ready' || i.status === 'error') && i.compressedResult
    );
    for (const item of pending) {
      enqueueUpload({
        id: item.id,
        compressedResult: item.compressedResult,
        fileName: item.fileName,
        targetFolder: folderNameRef.current,
      });
    }
  }

  // Timing & Estimated Time Remaining (ETA)
  const elapsedMs = batchStartTime ? Math.max(0, nowTick - batchStartTime) : 0;
  const completedTotal = uploadedCount + skippedCount;
  const remainingTotal = items.length - completedTotal;
  let etaLabel = '—';
  if (items.length > 0) {
    if (remainingTotal === 0) {
      etaLabel = 'Completed';
    } else if (!isOnline) {
      etaLabel = 'Paused (Offline)';
    } else if (isUploadPaused) {
      etaLabel = 'Paused';
    } else if (completedTotal > 0 && elapsedMs > 0) {
      const avgMsPerImage = elapsedMs / completedTotal;
      etaLabel = `~${formatDuration(avgMsPerImage * remainingTotal)}`;
    } else {
      etaLabel = 'Estimating...';
    }
  }

  const startTimeLabel = batchStartTime
    ? new Date(batchStartTime).toLocaleTimeString()
    : '—';

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-icon">D</div>
          <div>
            <h1>DriveDrop</h1>
            <p>
              5&times; parallel compression (&le; 1 MB) &amp; instant Google
              Drive upload
            </p>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          <span
            className={`badge ${isOnline ? 'badge-success' : 'badge-danger'}`}
          >
            {isOnline ? 'Online' : 'Offline — Uploads Paused'}
          </span>

          {user ? (
            <div className="user-pill">
              {user.photoURL && (
                <img
                  src={user.photoURL}
                  alt={user.displayName || 'User'}
                  className="user-avatar"
                />
              )}
              <div className="user-meta">
                <span className="user-name">
                  {user.displayName || 'Signed in'}
                </span>
                <span className="user-email">{user.email}</span>
              </div>
              {!driveToken && (
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ padding: '6px 12px', fontSize: '0.8rem' }}
                  onClick={handleGoogleLogin}
                  disabled={authLoading}
                >
                  {authLoading ? 'Connecting...' : 'Connect Google Drive'}
                </button>
              )}
              <button
                type="button"
                className="btn btn-ghost"
                onClick={handleSignOut}
              >
                Sign out
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="btn btn-google"
              onClick={handleGoogleLogin}
              disabled={authLoading}
            >
              <GoogleIcon />
              {authLoading ? 'Signing in...' : 'Sign in with Google'}
            </button>
          )}
        </div>
      </header>

      {!isOnline && (
        <div className="alert alert-warning">
          <strong>No internet connection detected.</strong> Uploads are paused,
          while image compression continues locally. Uploading will resume
          automatically as soon as your internet returns.
        </div>
      )}

      {errorMsg && <div className="alert alert-error">{errorMsg}</div>}

      <nav className="admin-tabs" aria-label="Admin sections">
        <button
          type="button"
          className={`admin-tab ${adminTab === 'upload' ? 'active' : ''}`}
          onClick={() => setAdminTab('upload')}
        >
          Upload Images
        </button>
        <button
          type="button"
          className={`admin-tab ${adminTab === 'gallery' ? 'active' : ''}`}
          onClick={() => setAdminTab('gallery')}
        >
          Galleries &amp; Share Links
        </button>
      </nav>

      {adminTab === 'gallery' ? (
        <AdminGallery
          driveToken={driveToken}
          preferredFolderName={folderName}
        />
      ) : (
        <>

      {!user && (
        <div className="card">
          <div className="card-header">
            <h2 className="card-title">
              <span className="step-badge">1</span>
              Connect your Google Account
            </h2>
          </div>
          <p
            style={{
              margin: '0 0 14px',
              color: 'var(--text-muted)',
              fontSize: '0.92rem',
            }}
          >
            Sign in with Google (powered by Firebase Auth) so images start
            compressing 5 at a time and upload to your Google Drive folder
            immediately as each one finishes.
          </p>
          <button
            type="button"
            className="btn btn-google"
            onClick={handleGoogleLogin}
            disabled={authLoading}
          >
            <GoogleIcon />
            {authLoading ? 'Signing in...' : 'Continue with Google'}
          </button>
        </div>
      )}

      {user && !driveToken && (
        <div className="alert alert-warning">
          You are signed in to Firebase as <strong>{user.email}</strong>, but
          your Google Drive access token is not active in this tab. Click{' '}
          <strong>Connect Google Drive</strong> in the top bar to enable
          automatic Drive uploads.
        </div>
      )}

      <section className="card">
        <div className="card-header">
          <h2 className="card-title">
            <span className="step-badge">1</span>
            Destination Google Drive Folder
          </h2>
          {driveToken ? (
            <span className="badge badge-success">Drive Connected</span>
          ) : (
            <span className="badge badge-warning">Drive Not Connected</span>
          )}
        </div>

        <label htmlFor="folder-name-input" className="field-label">
          Folder Name
        </label>
        <input
          id="folder-name-input"
          type="text"
          className="input"
          value={folderName}
          onChange={(e) => setFolderName(e.target.value)}
          placeholder="e.g. Compressed Photos or Work/2026"
        />
        <p className="hint">
          This folder is created in Google Drive (if needed) and every
          compressed image is uploaded directly inside it.
        </p>
      </section>

      <section className="card">
        <div className="card-header">
          <h2 className="card-title">
            <span className="step-badge">2</span>
            Select Images &mdash; Auto Compress (5 at once) &amp; Upload
          </h2>
          {items.length > 0 && (
            <span className="badge badge-info">
              {uploadedCount}/{items.length} uploaded
            </span>
          )}
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            handleFilesSelected(e.target.files);
            e.target.value = '';
          }}
        />

        <div
          className={`dropzone ${dragging ? 'dragging' : ''}`}
          onClick={() => fileInputRef.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={handleDrop}
        >
          <div style={{ fontSize: '1.8rem' }}>&#128444;&#65039;</div>
          <div className="dropzone-title">
            {isPipelineBusy
              ? `Pipeline active: ${compressingCount} compressing, ${uploadingCount} uploading...`
              : 'Drop multiple images here or click to browse'}
          </div>
          <div className="dropzone-sub">
            Compresses 5 images simultaneously to &le; 1 MB; each image uploads
            to &ldquo;{folderName.trim() || 'My Drive'}&rdquo; as soon as it is
            ready
          </div>
        </div>

        {items.length > 0 && (
          <>
            <div className="stats-grid" style={{ marginTop: '16px' }}>
              <div className="stat-box">
                <div className="stat-label">Starting Time</div>
                <div className="stat-value">{startTimeLabel}</div>
                <div className="stat-sub">Elapsed: {formatDuration(elapsedMs)}</div>
              </div>
              <div className="stat-box">
                <div className="stat-label">Estimated Time</div>
                <div className="stat-value" style={{ color: '#60a5fa' }}>
                  {etaLabel}
                </div>
                <div className="stat-sub">
                  {remainingTotal} remaining of {items.length}
                </div>
              </div>
              <div className="stat-box">
                <div className="stat-label">Upload Status</div>
                <div className="stat-value">
                  {!isOnline
                    ? 'Offline (Paused)'
                    : isUploadPaused
                    ? 'Paused'
                    : uploadingCount > 0
                    ? 'Uploading'
                    : 'Active'}
                </div>
                <div className="stat-sub">
                  Compressing: {compressingCount}/5 &middot; Ready: {readyCount}
                </div>
              </div>
            </div>

            <div className="batch-bar">
              <div
                style={{
                  display: 'flex',
                  gap: '8px',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                }}
              >
                <span className="badge badge-info">
                  Compressing: {compressingCount}/5
                </span>
                {queuedCount > 0 && (
                  <span className="badge badge-warning">
                    Queued: {queuedCount}
                  </span>
                )}
                <span className="badge badge-info">
                  Uploading: {uploadingCount}
                </span>
                <span className="badge badge-success">
                  Uploaded: {uploadedCount}/{items.length}
                </span>
                {skippedCount > 0 && (
                  <span className="badge badge-warning">
                    Skipped: {skippedCount}
                  </span>
                )}
              </div>
              <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => fileInputRef.current?.click()}
                >
                  + Add More
                </button>
                {isUploadPaused ? (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={handleResumeUploads}
                    disabled={!isOnline}
                  >
                    Resume Upload
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={handlePauseUploads}
                    disabled={remainingTotal === 0}
                  >
                    Pause Upload
                  </button>
                )}
                {(readyCount > 0 || failedCount > 0) && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={handleUploadRemaining}
                    disabled={!user || !driveToken || !isOnline}
                  >
                    Upload {readyCount + failedCount} Waiting
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={handleClearAll}
                  disabled={isPipelineBusy}
                >
                  Clear All
                </button>
              </div>
            </div>

            <div className="image-queue">
              {items.map((item) => {
                const res = item.compressedResult;
                const savingsPct = res
                  ? Math.max(
                      0,
                      Math.round((1 - res.compressedSize / res.originalSize) * 100)
                    )
                  : 0;

                return (
                  <div key={item.id} className="queue-card">
                    {item.previewUrl ? (
                      <img
                        src={item.previewUrl}
                        alt={item.fileName}
                        className="queue-thumb"
                      />
                    ) : (
                      <div
                        className="queue-thumb"
                        style={{
                          display: 'grid',
                          placeItems: 'center',
                          fontSize: '0.8rem',
                          color: 'var(--text-muted)',
                        }}
                      >
                        {item.status === 'queued'
                          ? 'In Queue...'
                          : 'Compressing...'}
                      </div>
                    )}

                    <div>
                      <div className="queue-top">
                        <div className="queue-stats">
                          {res ? (
                            <>
                              <span>
                                {formatBytes(res.originalSize)} &rarr;{' '}
                                <strong>{formatBytes(res.compressedSize)}</strong>
                              </span>
                              <span>&middot;</span>
                              <span>
                                {res.width}&times;{res.height}
                              </span>
                              <span className="badge badge-success">
                                Saved {savingsPct}%
                              </span>
                            </>
                          ) : (
                            <span>
                              {item.originalFile.name} (
                              {formatBytes(item.originalFile.size)})
                            </span>
                          )}
                        </div>

                        {item.status === 'queued' && (
                          <span className="badge badge-warning">Queued</span>
                        )}
                        {item.status === 'compressing' && (
                          <span className="badge badge-info">Compressing</span>
                        )}
                        {item.status === 'ready' && (
                          <span className="badge badge-warning">
                            {!isOnline
                              ? 'Compressed (Offline)'
                              : isUploadPaused
                              ? 'Compressed (Paused)'
                              : 'Ready to Upload'}
                          </span>
                        )}
                        {item.status === 'uploading' && (
                          <span className="badge badge-info">
                            Uploading {item.progress}%
                          </span>
                        )}
                        {item.status === 'uploaded' && (
                          <span className="badge badge-success">Uploaded</span>
                        )}
                        {item.status === 'skipped' && (
                          <span className="badge badge-warning">
                            Skipped (Already in Drive)
                          </span>
                        )}
                        {item.status === 'error' && (
                          <span className="badge badge-danger">Failed</span>
                        )}
                      </div>

                      <input
                        type="text"
                        className="input"
                        value={item.fileName}
                        disabled={
                          item.status === 'compressing' ||
                          item.status === 'uploading' ||
                          item.status === 'uploaded' ||
                          item.status === 'skipped'
                        }
                        onChange={(e) =>
                          updateItem(item.id, { fileName: e.target.value })
                        }
                        aria-label="Output file name"
                      />

                      {item.error && (
                        <p
                          className="hint"
                          style={{ color: '#fca5a5', marginTop: '6px' }}
                        >
                          {item.error}
                        </p>
                      )}

                      {item.status === 'uploading' && (
                        <div className="progress-track">
                          <div
                            className="progress-fill"
                            style={{ width: `${item.progress}%` }}
                          />
                        </div>
                      )}

                      <div className="queue-actions">
                        {res && (
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{ padding: '6px 12px', fontSize: '0.8rem' }}
                            onClick={() => handleDownloadCompressed(item)}
                          >
                            Download
                          </button>
                        )}
                        {item.uploadedData?.webViewLink && (
                          <a
                            href={item.uploadedData.webViewLink}
                            target="_blank"
                            rel="noreferrer"
                            className="btn btn-primary"
                            style={{ padding: '6px 12px', fontSize: '0.8rem' }}
                          >
                            Open in Drive
                          </a>
                        )}
                        <button
                          type="button"
                          className="btn btn-ghost"
                          onClick={() => handleRemoveItem(item.id)}
                          disabled={
                            item.status === 'compressing' ||
                            item.status === 'uploading'
                          }
                        >
                          Remove
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </section>

      {uploads.length > 0 && (
        <section className="card">
          <div className="card-header">
            <h2 className="card-title">
              <span className="step-badge">&#10003;</span>
              Uploaded to Google Drive ({uploads.length})
            </h2>
          </div>
          <ul className="history-list">
            {uploads.map((item) => (
              <li
                key={`${item.id}-${item.uploadedAt}`}
                className="history-item"
              >
                <div className="history-info">
                  <span className="history-name">{item.name}</span>
                  <span className="history-meta">
                    Folder: {item.folder} &middot; {formatBytes(item.size)}{' '}
                    &middot; {item.uploadedAt}
                  </span>
                </div>
                <a
                  href={item.webViewLink}
                  target="_blank"
                  rel="noreferrer"
                  className="btn btn-secondary"
                  style={{ padding: '7px 12px', fontSize: '0.82rem' }}
                >
                  Open in Drive
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}
        </>
      )}
    </div>
  );
}
