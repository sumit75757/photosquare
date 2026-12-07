import sharp from 'sharp';

/**
 * Generates a compressed preview JPEG within maxEdge (e.g. 1920px) and targetKb (e.g. 350 KB).
 */
export async function generateCompressedPreview(
  originalBuffer,
  { maxEdge = 1920, targetKb = 350 } = {}
) {
  const targetBytes = Math.max(100, targetKb) * 1024;
  const metadata = await sharp(originalBuffer).rotate().metadata();

  const basePipeline = sharp(originalBuffer)
    .rotate()
    .resize({
      width: maxEdge,
      height: maxEdge,
      fit: 'inside',
      withoutEnlargement: true,
    });

  let quality = 85;
  let previewBuffer = await basePipeline.clone().jpeg({ quality, mozjpeg: true }).toBuffer();

  while (previewBuffer.length > targetBytes && quality > 45) {
    quality -= 10;
    previewBuffer = await basePipeline.clone().jpeg({ quality, mozjpeg: true }).toBuffer();
  }

  const previewMeta = await sharp(previewBuffer).metadata();

  return {
    previewBuffer,
    width: metadata.width || previewMeta.width || 0,
    height: metadata.height || previewMeta.height || 0,
    sizeOriginal: originalBuffer.length,
    sizePreview: previewBuffer.length,
  };
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Applies a visible bottom-right corner watermark overlay to a preview image buffer.
 */
export async function applyWatermark(previewBuffer, watermarkText = 'Apt Aura Photography') {
  const meta = await sharp(previewBuffer).metadata();
  const width = meta.width || 1200;
  const height = meta.height || 800;
  const fontSize = Math.max(16, Math.round(width / 40));
  const safeText = escapeXml(watermarkText);

  const svg = `
    <svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
      <text x="${width - 24}" y="${height - 20}" text-anchor="end" font-family="Arial, sans-serif" font-size="${fontSize}" font-weight="700" fill="rgba(255,255,255,0.75)" stroke="rgba(0,0,0,0.45)" stroke-width="1">${safeText}</text>
    </svg>
  `;

  return sharp(previewBuffer)
    .composite([{ input: Buffer.from(svg), top: 0, left: 0 }])
    .jpeg({ quality: 82 })
    .toBuffer();
}
