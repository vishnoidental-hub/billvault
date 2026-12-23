// High-Precision AI Vision Bill Scanner (Gemini 3.8 Flash / Gemini 3.1 Pro — NO low-accuracy browser OCR)
import { getTodayISO, loadSavedPin } from './config.js';

/**
 * Prepares a crisp, high-resolution 2560px @ 0.92 JPEG image so small invoice numbers,
 * DD/MM/YYYY dates, and GST total tables remain razor-sharp for Vision AI while staying under 4 MB.
 */
export async function prepareScanImage(file) {
  if (!file || !(file.type || '').startsWith('image/') || file.type === 'image/svg+xml') {
    return file;
  }
  // If already a sharp image under 2.8 MB, send original untouched bytes!
  if (file.size <= 2.8 * 1024 * 1024 && (file.type === 'image/jpeg' || file.type === 'image/png' || file.type === 'image/webp')) {
    return file;
  }

  return new Promise((resolve) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const maxDim = 2560;
      let { width, height } = img;
      if (width > maxDim || height > maxDim) {
        const scale = Math.min(maxDim / width, maxDim / height);
        width = Math.round(width * scale);
        height = Math.round(height * scale);
      }
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, width, height);
      canvas.toBlob(
        (blob) => {
          if (!blob) return resolve(file);
          resolve(new File([blob], 'bill-scan-hd.jpg', { type: 'image/jpeg' }));
        },
        'image/jpeg',
        0.92
      );
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(file);
    };
    img.src = url;
  });
}

/**
 * Sends bill image/PDF to /api/extract (Gemini 3 Vision) and returns verified structured bill fields.
 */
export async function scanBillFile(file, defaultCurrency = 'INR', onStatus = null, existingFirms = []) {
  const todayISO = getTodayISO();
  const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '');

  if (onStatus) onStatus('Reading bill & billed firm with Gemini 3 AI Vision...');

  const prepared = isPdf ? file : await prepareScanImage(file);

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
    engine: data.engine || 'gemini-3'
  };
}
