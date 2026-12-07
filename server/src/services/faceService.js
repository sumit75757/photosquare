import { dbGet, dbUpdate } from './db.js';

export function euclideanDistance(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) {
    return Infinity;
  }
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const diff = a[i] - b[i];
    sum += diff * diff;
  }
  return Math.sqrt(sum);
}

/**
 * Converts face-api 128-D Euclidean distance into a 0-100 confidence score.
 * Typical same-person distance is 0.25 - 0.50; borderline is 0.50 - 0.62.
 */
export function distanceToConfidence(distance) {
  if (!Number.isFinite(distance)) return 0;
  const score = Math.round(Math.max(0, Math.min(99, (1 - distance / 1.1) * 100)));
  return score;
}

export function classifyConfidence(confidence) {
  if (confidence >= 60) return 'auto';
  if (confidence >= 44) return 'pending_review';
  return null;
}

/**
 * Matches a single photo's face descriptors against all registered clients for the same event.
 */
export async function matchPhotoAgainstEventClients(eventId, photoDescriptors = []) {
  if (!Array.isArray(photoDescriptors) || photoDescriptors.length === 0) {
    return {};
  }

  const allClients = (await dbGet('clients')) || {};
  const eventClients = Object.values(allClients).filter(
    (c) => c && c.eventId === eventId && Array.isArray(c.faceDescriptor) && c.faceDescriptor.length > 0
  );

  const matchedClients = {};

  for (const client of eventClients) {
    let bestDistance = Infinity;
    for (const desc of photoDescriptors) {
      const dist = euclideanDistance(client.faceDescriptor, desc);
      if (dist < bestDistance) {
        bestDistance = dist;
      }
    }

    const confidence = distanceToConfidence(bestDistance);
    const status = classifyConfidence(confidence);
    if (status) {
      matchedClients[client.id] = {
        clientId: client.id,
        clientName: client.name,
        confidence,
        status,
        flaggedByClient: false,
        flagReason: '',
        updatedAt: new Date().toISOString(),
      };
    }
  }

  return matchedClients;
}

/**
 * Matches a newly registered client selfie descriptor against all ready photos in an event.
 */
export async function matchClientAgainstEventPhotos(client) {
  if (!client || !Array.isArray(client.faceDescriptor) || client.faceDescriptor.length === 0) {
    return { autoCount: 0, reviewCount: 0 };
  }

  const allPhotos = (await dbGet('photos')) || {};
  const eventPhotos = Object.values(allPhotos).filter(
    (p) => p && p.eventId === client.eventId && Array.isArray(p.faceDescriptors) && p.faceDescriptors.length > 0
  );

  let autoCount = 0;
  let reviewCount = 0;

  for (const photo of eventPhotos) {
    let bestDistance = Infinity;
    for (const desc of photo.faceDescriptors) {
      const dist = euclideanDistance(client.faceDescriptor, desc);
      if (dist < bestDistance) {
        bestDistance = dist;
      }
    }

    const confidence = distanceToConfidence(bestDistance);
    const status = classifyConfidence(confidence);
    if (status) {
      const existing = photo.matchedClients?.[client.id];
      // Preserve explicit admin overrides or client flags
      if (existing && (existing.status === 'approved' || existing.status === 'rejected' || existing.flaggedByClient)) {
        continue;
      }

      const nextMatched = {
        ...(photo.matchedClients || {}),
        [client.id]: {
          clientId: client.id,
          clientName: client.name,
          confidence,
          status,
          flaggedByClient: false,
          flagReason: '',
          updatedAt: new Date().toISOString(),
        },
      };

      await dbUpdate(`photos/${photo.id}`, { matchedClients: nextMatched });
      if (status === 'auto') autoCount++;
      else reviewCount++;
    }
  }

  return { autoCount, reviewCount };
}
