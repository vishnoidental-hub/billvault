// High-Speed, High-Precision AI Vision Bill Scanner (Gemini 3.8 Flash / Gemini 3.1 Pro)
// Shrinks bulky 12-48MP camera photos down to razor-sharp ~1600px JPEG (~150-300 KB) using
// hardware-accelerated createImageBitmap so uploads & Gemini Vision token prefill run 5-10x faster.
import { getTodayISO, loadSavedPin } from './config.js';

/**
 * Hardware-accelerated image resize & JPEG compression helper.
 * Preserves aspect ratio and keeps fine receipt/handwriting text crisp while slashing byte size.
 */
export async function resizeImageFile(file, { maxDim = 1600, quality = 0.82, skipUnderBytes = 180 * 1024, outName = 'bill-scan.jpg' } = {}) {
  if (!file || !(file.type || '').startsWith('image/') || file.type === 'image/svg+xml') {
    return file;
  }
  // Tiny already-compressed web images don't need re-encoding
  if (
    file.size <= skipUnderBytes &&
    (file.type === 'image/jpeg' || file.type === 'image/webp' || file.type === 'image/png')
  ) {
    return file;
  }

  let source = null;
  let width = 0;
  let height = 0;
  let cleanup = () => {};

  try {
    if (typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(file);
      source = bitmap;
      width = bitmap.width;
      height = bitmap.height;
      cleanup = () => {
        try { bitmap.close(); } catch {}
      };
    } else {
      const objUrl = URL.createObjectURL(file);
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = reject;
        el.src = objUrl;
      });
      source = img;
      width = img.naturalWidth || img.width;
      height = img.naturalHeight || img.height;
      cleanup = () => {
        try { URL.revokeObjectURL(objUrl); } catch {}
      };
    }

    if (!width || !height) {
      cleanup();
      return file;
    }

    // If image dimensions AND byte size are already compact, skip re-encoding
    if (width <= maxDim && height <= maxDim && file.size <= skipUnderBytes * 2 && file.type === 'image/jpeg') {
      cleanup();
      return file;
    }

    let targetW = width;
    let targetH = height;
    if (width > maxDim || height > maxDim) {
      const scale = Math.min(maxDim / width, maxDim / height);
      targetW = Math.max(1, Math.round(width * scale));
      targetH = Math.max(1, Math.round(height * scale));
    }

    let blob = null;
    if (typeof OffscreenCanvas !== 'undefined') {
      const canvas = new OffscreenCanvas(targetW, targetH);
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(source, 0, 0, targetW, targetH);
      blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
    } else {
      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(source, 0, 0, targetW, targetH);
      blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
    }

    cleanup();
    if (!blob) return file;

    // Never return a larger file than the original if original is already compact JPEG/WebP
    if (blob.size >= file.size && width <= maxDim && height <= maxDim && (file.type === 'image/jpeg' || file.type === 'image/webp')) {
      return file;
    }

    return new File([blob], outName, { type: 'image/jpeg' });
  } catch {
    cleanup();
    return file;
  }
}

/**
 * Prepares a fast, razor-sharp 1600px @ 0.82 JPEG scan image (~150-300 KB instead of 2-4 MB)
 * so mobile upload + Gemini Vision processing completes in seconds while keeping 8pt text crisp.
 */
export async function prepareScanImage(file) {
  return resizeImageFile(file, {
    maxDim: 1600,
    quality: 0.82,
    skipUnderBytes: 180 * 1024,
    outName: 'bill-scan.jpg'
  });
}

/**
 * Sends bill image/PDF to /api/extract (Gemini 3 Vision) and returns verified structured bill fields.
 */
export async function scanBillFile(file, defaultCurrency = 'INR', onStatus = null, existingFirms = []) {
  const startedAt = performance.now();
  const todayISO = getTodayISO();
  const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '');

  if (onStatus) onStatus(isPdf ? 'Uploading PDF to Gemini 3 AI Vision...' : 'Optimizing receipt image for fast AI Vision...');

  const prepared = isPdf ? file : await prepareScanImage(file);

  if (onStatus) onStatus('Reading vendor, firm, dates & amount with Gemini 3 AI...');

  const form = new FormData();
  form.append('file', prepared);
  form.append('defaultCurrency', defaultCurrency);
  form.append('todayISO', todayISO);
  form.append('existingFirms', JSON.stringify(existingFirms || []));

  const headers = {};
  const pin = loadSavedPin();
  if (pin) headers['x-billvault-pin'] = pin;

  const res = await fetch('/api/extract', {
    method: 'POST',
    headers,
    body: form
  });

  const data = await res.json();

  if (!res.ok || !data.aiAvailable || !data.extracted) {
    const err = new Error(data.error || 'AI Vision extraction failed.');
    err.code = data.code || 'AI_ERROR';
    throw err;
  }

  return {
    ...data.extracted,
    engine: data.engine || 'gemini-3',
    durationMs: Math.round(performance.now() - startedAt),
    serverDurationMs: data.durationMs || null
  };
}
