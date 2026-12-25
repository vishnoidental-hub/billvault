// BillVault Configuration & Helpers (with cached Intl formatters for fast list rendering)

export const APP_VERSION = '2.3.0';

export const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

export const CATEGORIES = [
  { id: 'groceries', label: 'Groceries', color: '#10b981', bg: '#ecfdf5', icon: '🛒' },
  { id: 'utilities', label: 'Utilities', color: '#3b82f6', bg: '#eff6ff', icon: '⚡' },
  { id: 'dining', label: 'Dining & Food', color: '#f59e0b', bg: '#fffbeb', icon: '🍽️' },
  { id: 'medical', label: 'Medical & Health', color: '#ef4444', bg: '#fef2f2', icon: '💊' },
  { id: 'travel', label: 'Travel & Fuel', color: '#8b5cf6', bg: '#f5f3ff', icon: '⛽' },
  { id: 'housing', label: 'Rent & Housing', color: '#0ea5e9', bg: '#f0f9ff', icon: '🏠' },
  { id: 'shopping', label: 'Shopping', color: '#ec4899', bg: '#fdf2f8', icon: '🛍️' },
  { id: 'office', label: 'Office & Business', color: '#6366f1', bg: '#eef2ff', icon: '💼' },
  { id: 'subscriptions', label: 'Subscriptions', color: '#14b8a6', bg: '#f0fdfa', icon: '📱' },
  { id: 'other', label: 'Other', color: '#64748b', bg: '#f8fafc', icon: '🧾' }
];

export const CURRENCIES = [
  { code: 'INR', symbol: '₹', locale: 'en-IN', label: '₹ INR (Indian Rupee)' },
  { code: 'USD', symbol: '$', locale: 'en-US', label: '$ USD (US Dollar)' },
  { code: 'EUR', symbol: '€', locale: 'de-DE', label: '€ EUR (Euro)' },
  { code: 'GBP', symbol: '£', locale: 'en-GB', label: '£ GBP (British Pound)' },
  { code: 'CAD', symbol: 'CA$', locale: 'en-CA', label: 'CA$ CAD (Canadian Dollar)' },
  { code: 'AUD', symbol: 'A$', locale: 'en-AU', label: 'A$ AUD (Australian Dollar)' },
  { code: 'AED', symbol: 'AED ', locale: 'en-AE', label: 'AED (UAE Dirham)' }
];

export const SETTINGS_KEY = 'billvault_settings_v2';
export const PIN_KEY = 'billvault_pin_v1';

export const DEFAULT_SETTINGS = {
  currency: 'INR',
  theme: 'light',
  autoUploadAfterScan: false
};

// Fast O(1) lookup maps & cached Intl formatters (avoids re-constructing Intl objects per row)
const CATEGORY_MAP = new Map(CATEGORIES.map(c => [c.id, c]));
const CURRENCY_MAP = new Map(CURRENCIES.map(c => [c.code, c]));
const MONEY_FORMATTERS = new Map();
const READABLE_DATE_CACHE = new Map();
const SHORT_DATE_CACHE = new Map();
const READABLE_DATE_FMT = typeof Intl !== 'undefined'
  ? new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
  : null;
const SHORT_DATE_FMT = typeof Intl !== 'undefined'
  ? new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
  : null;

export function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

export function loadSavedPin() {
  try {
    return localStorage.getItem(PIN_KEY) || '';
  } catch {
    return '';
  }
}

export function savePin(pin) {
  try {
    if (pin) localStorage.setItem(PIN_KEY, pin);
    else localStorage.removeItem(PIN_KEY);
  } catch {}
}

export function getCategoryMeta(id) {
  return CATEGORY_MAP.get(id) || CATEGORIES[CATEGORIES.length - 1];
}

export function getCurrencyMeta(code) {
  return CURRENCY_MAP.get(code) || CURRENCIES[0];
}

export function formatMoney(amount, currencyCode = 'INR') {
  const num = Number(amount) || 0;
  const meta = getCurrencyMeta(currencyCode);
  let fmt = MONEY_FORMATTERS.get(meta.code);
  if (fmt === undefined) {
    try {
      fmt = new Intl.NumberFormat(meta.locale, {
        style: 'currency',
        currency: meta.code,
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
      });
    } catch {
      fmt = null;
    }
    MONEY_FORMATTERS.set(meta.code, fmt);
  }
  return fmt ? fmt.format(num) : `${meta.symbol}${num.toFixed(2)}`;
}

/**
 * Normalizes a Billed Firm (buyer/entity) name and snaps case-insensitively to existing firms
 */
export function normalizeFirmName(raw, existingFirms = []) {
  let s = String(raw ?? '')
    .replace(/^(?:m\/s\.?|messrs\.?|billed\s*to\s*:?|bill\s*to\s*:?|buyer\s*:?|customer\s*:?|consignee\s*:?)\s+/i, '')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[,.\-:\s]+|[,.\-:\s]+$/g, '')
    .trim();

  if (!s || /^(?:none|n\/a|na|null|unknown|cash|walk[\s-]*in|self|-)$/i.test(s)) {
    return 'General';
  }
  s = s.slice(0, 64).trim();

  const lower = s.toLowerCase();
  for (const ef of existingFirms) {
    if (ef && String(ef).trim().toLowerCase() === lower) {
      return String(ef).trim();
    }
  }
  return s;
}

/**
 * Computes the Firm + Date-wise Google Drive folder path segments:
 * Bills / <Firm Name> / 2026 / 12-December / 2026-12-23
 */
export function getDateFolderSegments(dateStr, rootFolderName = 'Bills', firmName = 'General') {
  const safeRoot = (rootFolderName || 'Bills').trim() || 'Bills';
  const safeFirm = normalizeFirmName(firmName);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || '');
  let year, monthIdx, day, fullDate;
  if (match) {
    year = match[1];
    monthIdx = Math.max(0, Math.min(11, parseInt(match[2], 10) - 1));
    day = match[3];
    fullDate = `${year}-${match[2]}-${day}`;
  } else {
    const now = new Date();
    year = String(now.getFullYear());
    monthIdx = now.getMonth();
    const mm = String(monthIdx + 1).padStart(2, '0');
    day = String(now.getDate()).padStart(2, '0');
    fullDate = `${year}-${mm}-${day}`;
  }
  const mm = String(monthIdx + 1).padStart(2, '0');
  const monthFolder = `${mm}-${MONTH_NAMES[monthIdx]}`;
  return {
    root: safeRoot,
    firm: safeFirm,
    year,
    month: monthFolder,
    monthNum: mm,
    monthName: MONTH_NAMES[monthIdx],
    date: fullDate,
    segments: [safeRoot, safeFirm, year, monthFolder, fullDate],
    pathString: `${safeRoot}/${safeFirm}/${year}/${monthFolder}/${fullDate}`
  };
}

export function getTodayISO() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function formatReadableDate(dateStr) {
  if (!dateStr) return '';
  const cached = READABLE_DATE_CACHE.get(dateStr);
  if (cached !== undefined) return cached;

  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) return dateStr;
  const d = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const formatted = READABLE_DATE_FMT
    ? READABLE_DATE_FMT.format(d)
    : d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  if (READABLE_DATE_CACHE.size > 1500) READABLE_DATE_CACHE.clear();
  READABLE_DATE_CACHE.set(dateStr, formatted);
  return formatted;
}

export function formatShortDate(dateStr) {
  if (!dateStr) return '';
  const cached = SHORT_DATE_CACHE.get(dateStr);
  if (cached !== undefined) return cached;

  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) return dateStr;
  const d = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const formatted = SHORT_DATE_FMT
    ? SHORT_DATE_FMT.format(d)
    : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  if (SHORT_DATE_CACHE.size > 1500) SHORT_DATE_CACHE.clear();
  SHORT_DATE_CACHE.set(dateStr, formatted);
  return formatted;
}

export function formatFileSize(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let val = bytes;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i++;
  }
  return `${val < 10 && i > 0 ? val.toFixed(1) : Math.round(val)} ${units[i]}`;
}

export function generateId() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return 'bill_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 9);
}
