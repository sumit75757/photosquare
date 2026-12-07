import fs from 'fs';
import path from 'path';
import admin from 'firebase-admin';
import { EventEmitter } from 'events';
import { v4 as uuidv4 } from 'uuid';
import { config } from '../config.js';

export const realtimeBus = new EventEmitter();
realtimeBus.setMaxListeners(100);

const DATA_DIR = path.join(config.rootDir, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

let rtdb = null;
let useFirebase = false;

function loadServiceAccount() {
  if (config.firebaseServiceAccountJson) {
    return JSON.parse(config.firebaseServiceAccountJson);
  }
  if (config.firebaseServiceAccountPath && fs.existsSync(config.firebaseServiceAccountPath)) {
    return JSON.parse(fs.readFileSync(config.firebaseServiceAccountPath, 'utf8'));
  }
  return null;
}

export function initDatabase() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  try {
    const serviceAccount = loadServiceAccount();
    if (serviceAccount && !admin.apps.length) {
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
        databaseURL: config.firebaseDatabaseUrl,
      });
      rtdb = admin.database();
      useFirebase = true;
      console.log('[DB] Connected to Firebase Realtime Database:', config.firebaseDatabaseUrl);
    } else {
      console.log('[DB] Using local JSON Realtime Store at', DB_FILE);
    }
  } catch (err) {
    console.warn('[DB] Firebase Admin init failed, using local JSON store:', err.message);
    useFirebase = false;
  }

  ensureInitialData();
}

function getDefaultData() {
  const ownerId = 'owner-1';
  const now = new Date().toISOString();
  return {
    studioSettings: {
      name: 'Apt Aura Photography',
      tagline: 'Timeless Wedding & Event Storytelling',
      logoUrl: '',
      coverPhotoUrl: '',
      primaryColor: '#4f46e5',
      accentColor: '#0f172a',
      watermarkText: config.watermarkText,
      previewMaxEdge: config.previewMaxEdge,
      previewTargetKb: config.previewTargetKb,
      retentionDays: config.retentionDays,
    },
    team: {
      [ownerId]: {
        id: ownerId,
        name: 'Sumit (Owner)',
        email: 'patelsumit75757@gmail.com',
        phone: '+919876543210',
        role: 'owner',
        status: 'active',
        createdAt: now,
      },
    },
    events: {},
    photos: {},
    clients: {},
    favorites: {},
    notifications: {},
    auditLogs: {},
    jobs: {},
  };
}

function readLocalDb() {
  if (!fs.existsSync(DB_FILE)) {
    const initial = getDefaultData();
    fs.writeFileSync(DB_FILE, JSON.stringify(initial, null, 2));
    return initial;
  }
  try {
    return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch {
    return getDefaultData();
  }
}

function writeLocalDb(data) {
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

function ensureInitialData() {
  if (!useFirebase && !fs.existsSync(DB_FILE)) {
    writeLocalDb(getDefaultData());
  }
}

function getByPath(obj, dbPath) {
  const parts = dbPath.split('/').filter(Boolean);
  let cur = obj;
  for (const part of parts) {
    if (cur == null || typeof cur !== 'object') return null;
    cur = cur[part];
  }
  return cur ?? null;
}

function setByPath(obj, dbPath, value) {
  const parts = dbPath.split('/').filter(Boolean);
  if (parts.length === 0) return value;
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    if (cur[key] == null || typeof cur[key] !== 'object') {
      cur[key] = {};
    }
    cur = cur[key];
  }
  const last = parts[parts.length - 1];
  if (value === null) {
    delete cur[last];
  } else {
    cur[last] = value;
  }
  return obj;
}

export async function dbGet(dbPath) {
  if (useFirebase && rtdb) {
    const snap = await rtdb.ref(dbPath).get();
    return snap.exists() ? snap.val() : null;
  }
  const db = readLocalDb();
  return getByPath(db, dbPath);
}

export async function dbSet(dbPath, value) {
  if (useFirebase && rtdb) {
    await rtdb.ref(dbPath).set(value);
  } else {
    const db = readLocalDb();
    setByPath(db, dbPath, value);
    writeLocalDb(db);
  }
  realtimeBus.emit('change', { path: dbPath, value, timestamp: Date.now() });
  return value;
}

export async function dbUpdate(dbPath, partial) {
  if (useFirebase && rtdb) {
    await rtdb.ref(dbPath).update(partial);
    const updated = await dbGet(dbPath);
    realtimeBus.emit('change', { path: dbPath, value: updated, timestamp: Date.now() });
    return updated;
  }
  const db = readLocalDb();
  const existing = getByPath(db, dbPath) || {};
  const merged = { ...existing, ...partial };
  setByPath(db, dbPath, merged);
  writeLocalDb(db);
  realtimeBus.emit('change', { path: dbPath, value: merged, timestamp: Date.now() });
  return merged;
}

export async function dbDelete(dbPath) {
  return dbSet(dbPath, null);
}

export async function logAudit({ actorId = 'system', actorName = 'System', action, targetType, targetId = '', details = '' }) {
  const id = uuidv4();
  const entry = {
    id,
    actorId,
    actorName,
    action,
    targetType,
    targetId,
    details,
    timestamp: new Date().toISOString(),
  };
  await dbSet(`auditLogs/${id}`, entry);
  return entry;
}

export function isFirebaseConnected() {
  return useFirebase;
}
