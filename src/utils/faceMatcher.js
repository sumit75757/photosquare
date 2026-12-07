import * as faceapi from '@vladmandic/face-api';
import { fetchPublicDriveImageBlob } from './googleDrive';

const MODEL_URL = 'https://cdn.jsdelivr.net/npm/@vladmandic/face-api/model';
let modelsLoadedPromise = null;

export function loadFaceModels() {
  if (!modelsLoadedPromise) {
    modelsLoadedPromise = Promise.all([
      faceapi.nets.ssdMobilenetv1.loadFromUri(MODEL_URL),
      faceapi.nets.faceLandmark68Net.loadFromUri(MODEL_URL),
      faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL),
    ]).catch((err) => {
      modelsLoadedPromise = null;
      throw err;
    });
  }
  return modelsLoadedPromise;
}

function loadImageFromBlob(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Failed to decode image for face detection.'));
    };
    img.src = url;
  });
}

/**
 * Extracts a 128-D face descriptor from a selfie File or Blob.
 */
export async function extractSelfieDescriptor(selfieBlob) {
  await loadFaceModels();
  const img = await loadImageFromBlob(selfieBlob);
  const detection = await faceapi
    .detectSingleFace(img, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.45 }))
    .withFaceLandmarks()
    .withFaceDescriptor();

  if (!detection) {
    throw new Error(
      'No face detected in your selfie. Please try a clearer, front-facing photo.'
    );
  }

  return detection.descriptor;
}

/**
 * Scans gallery photos and returns those containing a face matching the selfie descriptor.
 */
export async function findMatchingGalleryPhotos({
  selfieDescriptor,
  photos,
  apiKey,
  threshold = 0.56,
  onProgress,
}) {
  await loadFaceModels();
  const matches = [];

  for (let i = 0; i < photos.length; i++) {
    const photo = photos[i];
    if (typeof onProgress === 'function') {
      onProgress({ current: i + 1, total: photos.length, photo });
    }

    try {
      const blob = await fetchPublicDriveImageBlob(photo.id, apiKey);
      const img = await loadImageFromBlob(blob);
      const detections = await faceapi
        .detectAllFaces(
          img,
          new faceapi.SsdMobilenetv1Options({ minConfidence: 0.45 })
        )
        .withFaceLandmarks()
        .withFaceDescriptors();

      let bestDistance = Infinity;
      for (const det of detections) {
        const dist = faceapi.euclideanDistance(selfieDescriptor, det.descriptor);
        if (dist < bestDistance) {
          bestDistance = dist;
        }
      }

      if (bestDistance <= threshold) {
        const confidence = Math.max(
          0,
          Math.min(99, Math.round((1 - bestDistance) * 100))
        );
        matches.push({
          ...photo,
          distance: bestDistance,
          confidence,
        });
      }
    } catch {
      // Skip unreadable/corrupted image and continue scanning the rest
    }
  }

  return matches.sort((a, b) => a.distance - b.distance);
}

/**
 * Extracts all 128-D face descriptors (as plain number[]) from a File or Blob for backend indexing.
 */
export async function extractFaceDescriptorsFromFile(file) {
  try {
    await loadFaceModels();
    const img = await loadImageFromBlob(file);
    const detections = await faceapi
      .detectAllFaces(img, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.45 }))
      .withFaceLandmarks()
      .withFaceDescriptors();
    return detections.map((d) => Array.from(d.descriptor));
  } catch {
    return [];
  }
}

/**
 * Scans album photos by their previewUrl and returns matching photo IDs with confidence scores.
 */
export async function findMatchingPhotosByPreviewUrl({
  selfieDescriptor,
  photos,
  threshold = 0.56,
  onProgress,
}) {
  await loadFaceModels();
  const matches = [];

  for (let i = 0; i < photos.length; i++) {
    const photo = photos[i];
    if (typeof onProgress === 'function') {
      onProgress({ current: i + 1, total: photos.length });
    }
    try {
      const res = await fetch(photo.previewUrl);
      if (!res.ok) continue;
      const blob = await res.blob();
      const img = await loadImageFromBlob(blob);
      const detections = await faceapi
        .detectAllFaces(img, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.45 }))
        .withFaceLandmarks()
        .withFaceDescriptors();

      let bestDistance = Infinity;
      for (const det of detections) {
        const dist = faceapi.euclideanDistance(selfieDescriptor, det.descriptor);
        if (dist < bestDistance) bestDistance = dist;
      }
      if (bestDistance <= threshold) {
        const confidence = Math.max(0, Math.min(99, Math.round((1 - bestDistance) * 100)));
        matches.push({ photoId: photo.id, confidence });
      }
    } catch {
      // skip unreadable image
    }
  }

  return matches.sort((a, b) => b.confidence - a.confidence);
}
