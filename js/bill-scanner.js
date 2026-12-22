// Smart Bill Scanner — Primary: Server AI Vision (/api/extract), Fallback: Browser Tesseract OCR + Heuristic Parser
import { getTodayISO, loadSavedPin } from './config.js';

const TESSERACT_CDN = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';

let tesseractLoadPromise = null;

function loadTesseractScript() {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  if (tesseractLoadPromise) return tesseractLoadPromise;

  tesseractLoadPromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = TESSERACT_CDN;
    s.async = true;
    s.onload = () => resolve(window.Tesseract);
    s.onerror = () => {
      tesseractLoadPromise = null;
      reject(new Error('Could not load OCR engine. Check internet connection.'));
    };
    document.head.appendChild(s);
  });

  return tesseractLoadPromise;
}

/**
 * Downscales large camera photos before sending to AI/OCR so scanning completes in 1-2s
 */
export async function prepareScanImage(file) {
  if (!file || !(file.type || '').startsWith('image/') || file.type === 'image/svg+xml') {
    return file;
  }
  return new Promise((resolve) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const maxDim = 1600;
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
      ctx.drawImage(img, 0, 0, width, height);
      canvas.toBlob(
        (blob) => {
          if (!blob) return resolve(file);
          resolve(new File([blob], 'scan.jpg', { type: 'image/jpeg' }));
        },
        'image/jpeg',
        0.84
      );
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(file);
    };
    img.src = url;
  });
}

const MONTH_MAP = {
  jan: '01', january: '01',
  feb: '02', february: '02',
  mar: '03', march: '03',
  apr: '04', april: '04',
  may: '05',
  jun: '06', june: '06',
  jul: '07', july: '07',
  aug: '08', august: '08',
  sep: '09', sept: '09', september: '09',
  oct: '10', october: '10',
  nov: '11', november: '11',
  dec: '12', december: '12'
};

function normalizeYear(yStr) {
  if (yStr.length === 2) {
    const n = parseInt(yStr, 10);
    return n > 50 ? `19${yStr}` : `20${yStr}`;
  }
  return yStr;
}

function isValidYMD(y, m, d) {
  const yn = Number(y), mn = Number(m), dn = Number(d);
  return yn >= 2000 && yn <= 2100 && mn >= 1 && mn <= 12 && dn >= 1 && dn <= 31;
}

/**
 * Parses dates from receipt OCR text (supports DD/MM/YYYY, YYYY-MM-DD, DD-Mon-YYYY, Mon DD, YYYY)
 */
function extractDateFromText(text) {
  // 1. YYYY-MM-DD or YYYY/MM/DD
  const isoMatch = /\b(20\d{2})[-/.](0?[1-9]|1[0-2])[-/.](0?[1-9]|[12]\d|3[01])\b/.exec(text);
  if (isoMatch) {
    const [, y, m, d] = isoMatch;
    return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  }

  // 2. DD Mon YYYY or DD-Mon-YY (e.g. 22 Dec 2026, 22-Dec-26)
  const dmyAlpha = /\b(0?[1-9]|[12]\d|3[01])[\s\-/,]+([A-Za-z]{3,9})[\s\-/,]+(\d{2,4})\b/.exec(text);
  if (dmyAlpha) {
    const mm = MONTH_MAP[dmyAlpha[2].toLowerCase()];
    const yy = normalizeYear(dmyAlpha[3]);
    if (mm && isValidYMD(yy, mm, dmyAlpha[1])) {
      return `${yy}-${mm}-${dmyAlpha[1].padStart(2, '0')}`;
    }
  }

  // 3. Mon DD, YYYY (e.g. Dec 22, 2026)
  const mdyAlpha = /\b([A-Za-z]{3,9})[\s\-]+(0?[1-9]|[12]\d|3[01]),?[\s\-]+(\d{2,4})\b/.exec(text);
  if (mdyAlpha) {
    const mm = MONTH_MAP[mdyAlpha[1].toLowerCase()];
    const yy = normalizeYear(mdyAlpha[3]);
    if (mm && isValidYMD(yy, mm, mdyAlpha[2])) {
      return `${yy}-${mm}-${mdyAlpha[2].padStart(2, '0')}`;
    }
  }

  // 4. DD/MM/YYYY or DD-MM-YY (standard in India/UK)
  const numericMatches = text.matchAll(/\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})\b/g);
  for (const m of numericMatches) {
    let p1 = parseInt(m[1], 10);
    let p2 = parseInt(m[2], 10);
    const yy = normalizeYear(m[3]);
    // Prefer DD/MM/YYYY unless p2 > 12 (then MM/DD/YYYY)
    let day = p1, month = p2;
    if (p2 > 12 && p1 <= 12) {
      month = p1;
      day = p2;
    }
    if (isValidYMD(yy, month, day)) {
      return `${yy}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }

  return getTodayISO();
}

function parseMoneyString(raw) {
  const cleaned = raw.replace(/[, ]/g, '');
  const val = parseFloat(cleaned);
  if (!Number.isFinite(val) || val <= 0 || val > 10000000) return 0;
  return val;
}

/**
 * Extracts final bill total from OCR lines
 */
function extractAmountFromLines(lines, fullText) {
  const totalPatterns = [
    /(?:grand\s*total|net\s*(?:amount|payable|total)|amount\s*payable|total\s*(?:paid|amount|due|bill|payable)|bill\s*amount|balance\s*due)[^\d₹$€£]*[₹$€£]?\s*(?:rs\.?|inr)?\s*(\d{1,3}(?:,\d{2,3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/i,
    /\btotal\b(?!\s*(?:qty|items|tax|gst|discount|saving))[^\d₹$€£]*[₹$€£]?\s*(?:rs\.?|inr)?\s*(\d{1,3}(?:,\d{2,3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/i
  ];

  // Scan bottom-up for total lines (totals appear near the bottom of receipts)
  const reversed = [...lines].reverse();
  for (const pat of totalPatterns) {
    for (const line of reversed) {
      if (/sub\s*total/i.test(line)) continue;
      const m = pat.exec(line);
      if (m) {
        const val = parseMoneyString(m[1]);
        if (val > 0) return val;
      }
    }
  }

  // Look for explicit currency-prefixed amounts (₹ 450.00, Rs. 1,240.00, $24.50)
  const curMatches = [...fullText.matchAll(/(?:[₹$€£]|rs\.?|inr)\s*(\d{1,3}(?:,\d{2,3})*(?:\.\d{1,2})?|\d+\.\d{2})/gi)];
  let bestCur = 0;
  for (const m of curMatches) {
    const v = parseMoneyString(m[1]);
    if (v > bestCur) bestCur = v;
  }
  if (bestCur > 0) return bestCur;

  // Fallback: largest decimal number with .XX (ignoring years like 2026)
  const decMatches = [...fullText.matchAll(/\b(\d{1,3}(?:,\d{2,3})*\.\d{2}|\d+\.\d{2})\b/g)];
  let maxDec = 0;
  for (const m of decMatches) {
    const v = parseMoneyString(m[1]);
    if (v > maxDec && v < 1000000) maxDec = v;
  }
  return maxDec;
}

function detectCurrencyFromText(text, fallback = 'INR') {
  if (/₹|\binr\b|\brs\.?\s*\d/i.test(text)) return 'INR';
  if (/€|\beur\b/i.test(text)) return 'EUR';
  if (/£|\bgbp\b/i.test(text)) return 'GBP';
  if (/\baed\b|\bdhs\b/i.test(text)) return 'AED';
  if (/\$|\busd\b/i.test(text)) return 'USD';
  return fallback;
}

function extractVendorFromLines(lines) {
  const skipRegex = /^(?:tax\s*invoice|retail\s*invoice|cash\s*memo|bill\s*of\s*supply|receipt|estimate|welcome|original|duplicate|gstin|gst\s*no|cin\s*:|pan\s*:|ph\s*:|tel\s*:|mob\s*:|date\s*:|invoice|bill\s*no)/i;

  for (const raw of lines.slice(0, 10)) {
    const line = raw.replace(/[|_*=~#]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (line.length < 3 || line.length > 52) continue;
    if (skipRegex.test(line)) continue;
    // Skip lines that are mostly digits/phone numbers/dates
    const letters = (line.match(/[A-Za-z]/g) || []).length;
    if (letters < 3 || letters < line.length * 0.35) continue;
    return line;
  }
  return 'Scanned Bill';
}

function classifyCategoryFromText(text) {
  const t = text.toLowerCase();
  const rules = [
    { id: 'medical', kw: ['pharmacy', 'medical', 'hospital', 'clinic', 'dental', 'chemist', 'druggist', 'diagnostic', 'pathology', 'apollo', 'medplus', 'tablet', 'rx', 'doctor', 'health', 'surgical'] },
    { id: 'utilities', kw: ['electricity', 'electric', 'power', 'water bill', 'gas', 'bescom', 'uppcl', 'mahadiscom', 'tneb', 'bses', 'indane', 'bharatgas', 'hp gas', 'utility'] },
    { id: 'groceries', kw: ['supermarket', 'grocery', 'groceries', 'mart', 'kirana', 'fresh', 'vegetables', 'dairy', 'milk', 'dmart', 'reliance smart', 'bigbasket', 'blinkit', 'zepto'] },
    { id: 'dining', kw: ['restaurant', 'cafe', 'coffee', 'bakery', 'food', 'dining', 'pizza', 'burger', 'hotel', 'bistro', 'swiggy', 'zomato', 'starbucks', 'kitchen', 'sweets'] },
    { id: 'travel', kw: ['petrol', 'diesel', 'fuel', 'indian oil', 'iocl', 'hpcl', 'bpcl', 'shell', 'airline', 'flight', 'irctc', 'uber', 'ola', 'toll', 'parking', 'cab'] },
    { id: 'subscriptions', kw: ['broadband', 'internet', 'fiber', 'airtel', 'jio', 'vi ', 'bsnl', 'recharge', 'subscription', 'netflix', 'cloud'] },
    { id: 'office', kw: ['stationery', 'printer', 'courier', 'dtdc', 'bluedart', 'office', 'wholesale', 'distributor', 'enterprise', 'supplies'] },
    { id: 'housing', kw: ['rent', 'maintenance', 'society', 'hardware', 'electricals', 'plumbing', 'paint'] },
    { id: 'shopping', kw: ['amazon', 'flipkart', 'apparel', 'fashion', 'garments', 'footwear', 'electronics', 'store', 'mall', 'retail'] }
  ];

  for (const rule of rules) {
    if (rule.kw.some(k => t.includes(k))) return rule.id;
  }
  return 'other';
}

function extractNotesFromText(text) {
  const parts = [];
  const invMatch = /(?:inv(?:oice)?|bill|receipt)\s*(?:no\.?|#|num(?:ber)?)?\s*[:\-]?\s*([A-Z0-9\-\/]{3,22})/i.exec(text);
  if (invMatch && /\d/.test(invMatch[1])) {
    parts.push(`Bill #${invMatch[1]}`);
  }
  const gstMatch = /\b(\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z])\b/.exec(text);
  if (gstMatch) {
    parts.push(`GSTIN: ${gstMatch[1]}`);
  }
  return parts.join(' · ');
}

/**
 * Main entry point: scans a bill image/PDF and returns { vendor, date, amount, currency, category, notes, engine }
 */
export async function scanBillFile(file, defaultCurrency = 'INR', onStatus = null) {
  const todayISO = getTodayISO();
  const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '');

  if (onStatus) onStatus('Analyzing bill with AI Vision...');

  const prepared = isPdf ? file : await prepareScanImage(file);

  // 1. Try Server AI Vision (/api/extract with Gemini 2.5 Flash)
  try {
    const form = new FormData();
    form.append('file', prepared);
    form.append('defaultCurrency', defaultCurrency);
    form.append('todayISO', todayISO);

    const headers = {};
    const pin = loadSavedPin();
    if (pin) headers['x-billvault-pin'] = pin;

    const res = await fetch('/api/extract', {
      method: 'POST',
      headers,
      body: form
    });

    if (res.ok) {
      const data = await res.json();
      if (data.aiAvailable && data.extracted) {
        return {
          ...data.extracted,
          engine: 'ai'
        };
      }
    }
  } catch {
    // Fall through to client-side OCR
  }

  // 2. Fallback: Built-in Browser OCR (Tesseract.js) for image receipts
  if (isPdf) {
    const cleanPdfName = (file.name || 'PDF Bill').replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ').trim();
    return {
      vendor: cleanPdfName || 'PDF Invoice',
      date: todayISO,
      amount: 0,
      currency: defaultCurrency,
      category: classifyCategoryFromText(cleanPdfName),
      notes: 'Add GEMINI_API_KEY in Vercel to auto-read PDF text & amounts',
      engine: 'filename'
    };
  }

  if (onStatus) onStatus('Reading receipt text (OCR)...');
  const Tesseract = await loadTesseractScript();
  const result = await Tesseract.recognize(prepared, 'eng', {
    logger: (m) => {
      if (m.status === 'recognizing text' && onStatus) {
        const pct = Math.round((m.progress || 0) * 100);
        onStatus(`Reading bill details (${pct}%)...`);
      }
    }
  });

  const rawText = result?.data?.text || '';
  const lines = rawText
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);

  return {
    vendor: extractVendorFromLines(lines),
    date: extractDateFromText(rawText),
    amount: extractAmountFromLines(lines, rawText),
    currency: detectCurrencyFromText(rawText, defaultCurrency),
    category: classifyCategoryFromText(rawText),
    notes: extractNotesFromText(rawText),
    engine: 'ocr'
  };
}
