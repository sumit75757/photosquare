import { useEffect, useState } from 'react';
import {
  auth,
  onAuthStateChanged,
  signInWithGoogleDrive,
  signOutGoogle,
} from './firebase';
import AdminDashboard from './components/AdminDashboard';
import ClientGallery from './components/ClientGallery';

function getAlbumIdFromUrl() {
  const pathMatch = window.location.pathname.match(/^\/gallery\/([^/?#]+)/);
  if (pathMatch) return decodeURIComponent(pathMatch[1]);
  const params = new URLSearchParams(window.location.search);
  return params.get('albumId') || '';
}

export default function App() {
  const params = new URLSearchParams(window.location.search);
  const urlEventCode = params.get('eventCode') || '';
  const urlAlbumId = getAlbumIdFromUrl();

  const [mode, setMode] = useState(urlEventCode || urlAlbumId ? 'client' : 'admin');
  const [clientEventCode, setClientEventCode] = useState(urlEventCode);
  const [user, setUser] = useState(null);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (u) => {
      setUser(u || null);
    });
    return unsub;
  }, []);

  async function handleGoogleSignIn() {
    try {
      await signInWithGoogleDrive();
    } catch {
      // handled in UI if needed
    }
  }

  // Dedicated standalone Client Gallery URL (/gallery/:albumId or ?albumId=...) — completely separate from Admin
  if (urlAlbumId) {
    return (
      <div className="app-root">
        <main className="main-container">
          <ClientGallery albumId={urlAlbumId} standalone />
        </main>
      </div>
    );
  }

  return (
    <div className="app-root">
      <nav className="top-nav">
        <div className="row gap-sm" style={{ alignItems: 'center' }}>
          <span className="brand-mark">P</span>
          <div>
            <strong style={{ fontSize: 16, display: 'block', lineHeight: 1.1 }}>PhotoSquare</strong>
            <span className="muted" style={{ fontSize: 11 }}>Apt Aura Studio Platform</span>
          </div>
        </div>

        <div className="row gap-sm" style={{ alignItems: 'center', flexWrap: 'wrap' }}>
          <button
            type="button"
            className={`tab-btn ${mode === 'admin' ? 'active' : ''}`}
            onClick={() => setMode('admin')}
          >
            Studio Admin
          </button>
          <button
            type="button"
            className={`tab-btn ${mode === 'client' ? 'active' : ''}`}
            onClick={() => setMode('client')}
          >
            Client Gallery
          </button>
          {user ? (
            <button type="button" className="btn btn-sm" onClick={signOutGoogle}>
              Sign Out ({user.displayName || user.email})
            </button>
          ) : (
            <button type="button" className="btn btn-sm" onClick={handleGoogleSignIn}>
              Sign in with Google
            </button>
          )}
        </div>
      </nav>

      <main className="main-container">
        {mode === 'admin' ? (
          <AdminDashboard
            user={user}
            onOpenClientMode={(code) => {
              setClientEventCode(code || '');
              setMode('client');
            }}
          />
        ) : (
          <ClientGallery
            initialEventCode={clientEventCode}
            onBackToAdmin={() => setMode('admin')}
          />
        )}
      </main>
    </div>
  );
}
