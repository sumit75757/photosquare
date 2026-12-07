import fs from 'fs';
import admin from 'firebase-admin';
import { EventEmitter } from 'events';
import { v4 as uuidv4 } from 'uuid';
import { config } from '../config.js';

export const realtimeBus = new EventEmitter();
realtimeBus.setMaxListeners(100);

let rtdb = null;
let useAdminSdk = false;
let resolvedDbUrl = '';

function loadServiceAccount() {
  if (config.firebaseServiceAccountJson) {
    return JSON.parse(config.firebaseServiceAccountJson);
  }
  if (config.firebaseServiceAccountPath && fs.existsSync(config.firebaseServiceAccountPath)) {
    return JSON.parse(fs.readFileSync(config.firebaseServiceAccountPath, 'utf8'));
  }
  return null;
}

function getDbBaseUrl() {
  return (resolvedDbUrl || config.firebaseDatabaseUrl).replace(/\/+$/, '');
}

function buildRestUrl(dbPath, baseOverride = '') {
  const cleanPath = String(dbPath || '').replace(/^\/+|\/+$/g, '');
  const secret = process.env.FIREBASE_DB_SECRET || '';
  const auth = secret ? `?auth=${encodeURIComponent(secret)}` : '';
  const base = (baseOverride || getDbBaseUrl()).replace(/\/+$/, '');
  return `${base}/${cleanPath}.json${auth}`;
}

async function rtdbFetch(dbPath, init) {
  let res = await fetch(buildRestUrl(dbPath), init);
  if (res.status === 404) {
    const body = await res.clone().json().catch(() => null);
    if (body?.correctUrl) {
      resolvedDbUrl = body.correctUrl;
      res = await fetch(buildRestUrl(dbPath, body.correctUrl), init);
    }
  }
  return res;
}

export function initDatabase() {
  try {
    const serviceAccount = loadServiceAccount();
    if (serviceAccount && !admin.apps.length) {
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
        databaseURL: config.firebaseDatabaseUrl,
      });
      rtdb = admin.database();
      useAdminSdk = true;
      console.log('[DB] Connected to Firebase RTDB (Admin SDK):', config.firebaseDatabaseUrl);
      return;
    }
  } catch (err) {
    console.warn('[DB] Firebase Admin SDK init failed, using RTDB REST API:', err.message);
  }
  useAdminSdk = false;
  console.log('[DB] Connected to Firebase RTDB (REST API):', getDbBaseUrl());
}

export async function dbGet(dbPath) {
  if (useAdminSdk && rtdb) {
    const snap = await rtdb.ref(dbPath).get();
    return snap.exists() ? snap.val() : null;
  }
  const res = await rtdbFetch(dbPath);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Firebase RTDB read failed (${res.status}): ${text}`);
  }
  return res.json();
}

export async function dbSet(dbPath, value) {
  if (useAdminSdk && rtdb) {
    await rtdb.ref(dbPath).set(value);
  } else {
    const res = await rtdbFetch(dbPath, {
      method: value === null ? 'DELETE' : 'PUT',
      headers: value === null ? undefined : { 'Content-Type': 'application/json' },
      body: value === null ? undefined : JSON.stringify(value),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Firebase RTDB write failed (${res.status}): ${text}`);
    }
  }
  realtimeBus.emit('change', { path: dbPath, value, timestamp: Date.now() });
  return value;
}

export async function dbUpdate(dbPath, partial) {
  let updated;
  if (useAdminSdk && rtdb) {
    await rtdb.ref(dbPath).update(partial);
    updated = await dbGet(dbPath);
  } else {
    const res = await rtdbFetch(dbPath, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(partial),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Firebase RTDB update failed (${res.status}): ${text}`);
    }
    updated = await dbGet(dbPath);
  }
  realtimeBus.emit('change', { path: dbPath, value: updated, timestamp: Date.now() });
  return updated;
}

export async function dbDelete(dbPath) {
  return dbSet(dbPath, null);
}

export async function logAudit({
  actorId = 'system',
  actorName = 'System',
  action,
  targetType,
  targetId = '',
  details = '',
}) {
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
  return true;
}
