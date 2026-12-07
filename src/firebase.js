import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  onAuthStateChanged,
} from 'firebase/auth';

export const FIREBASE_API_KEY = 'AIzaSyBeGEj7wu6CeIeX8zvqNo-cylp3Njyn3Ms';

const firebaseConfig = {
  apiKey: FIREBASE_API_KEY,
  authDomain: 'sumitkathrotiya-4ed65.firebaseapp.com',
  projectId: 'sumitkathrotiya-4ed65',
  storageBucket: 'sumitkathrotiya-4ed65.appspot.com',
  messagingSenderId: '593846135971',
  appId: '1:593846135971:web:d1371758afe7b605c2a316',
  measurementId: 'G-T8PTQG7PQN',
};

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);

const DRIVE_TOKEN_KEY = 'drivedrop_google_access_token';
const DRIVE_TOKEN_EXP_KEY = 'drivedrop_google_token_expiry';

function createGoogleProvider() {
  const provider = new GoogleAuthProvider();
  provider.addScope('https://www.googleapis.com/auth/drive');
  provider.setCustomParameters({
    prompt: 'consent',
    access_type: 'online',
  });
  return provider;
}

export function getStoredDriveToken() {
  const token = sessionStorage.getItem(DRIVE_TOKEN_KEY);
  const expiry = Number(sessionStorage.getItem(DRIVE_TOKEN_EXP_KEY) || 0);
  if (!token || !expiry || Date.now() >= expiry) {
    return null;
  }
  return token;
}

export function clearStoredDriveToken() {
  sessionStorage.removeItem(DRIVE_TOKEN_KEY);
  sessionStorage.removeItem(DRIVE_TOKEN_EXP_KEY);
}

/**
 * Signs in with Google via Firebase Auth and extracts the Google Drive OAuth access token.
 */
export async function signInWithGoogleDrive() {
  const provider = createGoogleProvider();
  const result = await signInWithPopup(auth, provider);
  const credential = GoogleAuthProvider.credentialFromResult(result);
  const accessToken = credential?.accessToken;

  if (!accessToken) {
    throw new Error(
      'Google sign-in succeeded, but no Drive access token was returned. Please try again and grant Google Drive permission.'
    );
  }

  // Google OAuth access tokens from Firebase popup typically last 3600s (1 hour).
  // Store with a 55-minute safety window in sessionStorage.
  sessionStorage.setItem(DRIVE_TOKEN_KEY, accessToken);
  sessionStorage.setItem(
    DRIVE_TOKEN_EXP_KEY,
    String(Date.now() + 55 * 60 * 1000)
  );

  return {
    user: result.user,
    accessToken,
  };
}

export async function signOutGoogle() {
  clearStoredDriveToken();
  await signOut(auth);
}

export { onAuthStateChanged };
