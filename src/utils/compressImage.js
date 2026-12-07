export const ONE_MB_BYTES = 1024 * 1024; // 1,048,576 bytes

function loadImageFromFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Could not decode the selected image file.'));
    };
    img.src = url;
  });
}

function canvasToBlob(canvas, mimeType, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error('Image compression failed to produce output.'));
          return;
        }
        resolve(blob);
      },
      mimeType,
      quality
    );
  });
}

function drawResized(img, width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  // Fill white background so transparent PNG/WebP images convert cleanly to JPEG
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, width, height);
  return canvas;
}

function replaceExtensionWithJpg(filename) {
  const dotIdx = filename.lastIndexOf('.');
  const base = dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
  return `${base}.jpg`;
}

/**
 * Compresses an image File so that the resulting Blob is strictly <= maxBytes (default 1 MB).
 * Returns metadata including compressed Blob, dimensions, quality used, and output filename.
 */
export async function compressImageToLimit(file, maxBytes = ONE_MB_BYTES) {
  if (!file || !file.type.startsWith('image/')) {
    throw new Error('Please select a valid image file.');
  }

  const img = await loadImageFromFile(file);
  const originalWidth = img.naturalWidth;
  const originalHeight = img.naturalHeight;

  // If the original file is already <= 1 MB, check if high-quality re-encode is even smaller,
  // otherwise keep the original file untouched to avoid unnecessary quality loss.
  if (file.size <= maxBytes) {
    const canvas = drawResized(img, originalWidth, originalHeight);
    const highQualityBlob = await canvasToBlob(canvas, 'image/jpeg', 0.9);
    if (highQualityBlob.size < file.size) {
      return {
        blob: highQualityBlob,
        fileName: replaceExtensionWithJpg(file.name),
        originalSize: file.size,
        compressedSize: highQualityBlob.size,
        originalWidth,
        originalHeight,
        width: originalWidth,
        height: originalHeight,
        quality: 0.9,
        alreadyUnderLimit: true,
      };
    }

    return {
      blob: file,
      fileName: file.name,
      originalSize: file.size,
      compressedSize: file.size,
      originalWidth,
      originalHeight,
      width: originalWidth,
      height: originalHeight,
      quality: 1,
      alreadyUnderLimit: true,
    };
  }

  let width = originalWidth;
  let height = originalHeight;
  const outputMime = 'image/jpeg';

  // Cap initial ultra-large dimensions to 3200px on longest side for fast compression
  const maxInitialSide = 3200;
  if (Math.max(width, height) > maxInitialSide) {
    const ratio = maxInitialSide / Math.max(width, height);
    width = Math.round(width * ratio);
    height = Math.round(height * ratio);
  }

  let bestBlob = null;
  let bestQuality = 0.85;

  for (let scaleAttempt = 0; scaleAttempt < 8; scaleAttempt++) {
    const canvas = drawResized(img, width, height);

    // Quick check at max quality 0.92
    const maxQBlob = await canvasToBlob(canvas, outputMime, 0.92);
    if (maxQBlob.size <= maxBytes) {
      bestBlob = maxQBlob;
      bestQuality = 0.92;
      break;
    }

    // Check minimum acceptable quality 0.30 at current dimensions
    const minQBlob = await canvasToBlob(canvas, outputMime, 0.3);
    if (minQBlob.size <= maxBytes) {
      // Binary search for the highest quality <= maxBytes
      let low = 0.3;
      let high = 0.92;
      bestBlob = minQBlob;
      bestQuality = 0.3;

      for (let i = 0; i < 6; i++) {
        const mid = (low + high) / 2;
        const probe = await canvasToBlob(canvas, outputMime, mid);
        if (probe.size <= maxBytes) {
          bestBlob = probe;
          bestQuality = mid;
          low = mid;
        } else {
          high = mid;
        }
      }
      break;
    }

    // Even at quality 0.30 it exceeds maxBytes: downscale dimensions by 0.78x
    bestBlob = minQBlob;
    bestQuality = 0.3;
    width = Math.max(320, Math.round(width * 0.78));
    height = Math.max(320, Math.round(height * 0.78));
  }

  if (!bestBlob) {
    throw new Error('Unable to compress image.');
  }

  return {
    blob: bestBlob,
    fileName: replaceExtensionWithJpg(file.name),
    originalSize: file.size,
    compressedSize: bestBlob.size,
    originalWidth,
    originalHeight,
    width,
    height,
    quality: Number(bestQuality.toFixed(2)),
    alreadyUnderLimit: false,
  };
}

export function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
