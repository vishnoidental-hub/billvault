// BillVault Configuration & Helpers

export const APP_VERSION = '1.1.0';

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

export const SETTINGS_KEY = 'billvault_settings_v1';

export const DEFAULT_SETTINGS = {
  googleClientId: '215765774431-hmbc2kjh6rhbkftogorg133ehs5jcbla.apps.googleusercontent.com',
  rootFolderName: 'Bills',
  currency: 'INR',
  theme: 'light'
};

export function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      googleClientId: parsed.googleClientId || DEFAULT_SETTINGS.googleClientId
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

export function getCategoryMeta(id) {
  return CATEGORIES.find(c => c.id === id) || CATEGORIES[CATEGORIES.length - 1];
}

export function getCurrencyMeta(code) {
  return CURRENCIES.find(c => c.code === code) || CURRENCIES[0];
}

export function formatMoney(amount, currencyCode = 'INR') {
  const num = Number(amount) || 0;
  const meta = getCurrencyMeta(currencyCode);
  try {
    return new Intl.NumberFormat(meta.locale, {
      style: 'currency',
      currency: meta.code,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    }).format(num);
  } catch {
    return `${meta.symbol}${num.toFixed(2)}`;
  }
}

/**
 * Computes the date-wise Google Drive folder path segments:
 * Bills / 2026 / 12-December / 2026-12-22
 */
export function getDateFolderSegments(dateStr, rootFolderName = 'Bills') {
  const safeRoot = (rootFolderName || 'Bills').trim() || 'Bills';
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
    year,
    month: monthFolder,
    monthNum: mm,
    monthName: MONTH_NAMES[monthIdx],
    date: fullDate,
    segments: [safeRoot, year, monthFolder, fullDate],
    pathString: `${safeRoot}/${year}/${monthFolder}/${fullDate}`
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
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) return dateStr;
  const d = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
}

export function sanitizeFilename(name) {
  return (name || 'bill')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 60)
    .replace(/^-|-$/g, '') || 'bill';
}

export function buildDriveFileName(bill, originalFileName, index = 0) {
  const extMatch = /\.([a-zA-Z0-9]+)$/.exec(originalFileName || '');
  const ext = extMatch ? extMatch[1].toLowerCase() : 'bin';
  const safeVendor = sanitizeFilename(bill.vendor);
  const amtPart = bill.amount ? `_${Number(bill.amount).toFixed(2)}` : '';
  const suffix = index > 0 ? `_${index + 1}` : '';
  return `${bill.date}_${safeVendor}${amtPart}${suffix}.${ext}`;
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
