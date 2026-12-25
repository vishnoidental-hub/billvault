// Shared server-side Google Drive v3 client using Global Vercel Environment Variables
// Optimized with L1 (Fluid Compute warm memory) + L2 (AES-256-GCM encrypted Vercel Runtime Cache),
// single-flight deduplication, batched Drive discovery, and non-blocking cache persistence.
import crypto from 'node:crypto';
import { getCache, waitUntil } from '@vercel/functions';

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const INDEX_FILENAME = 'bills-index.json';
const AI_CONFIG_FILENAME = 'billvault-ai-config.json';
const PUSH_CONFIG_FILENAME = 'billvault-push-config.json';
const USERS_CONFIG_FILENAME = 'billvault-users.json';

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

// ---------- L1 Warm-Memory & L2 Encrypted Runtime Cache ----------
const L1_CACHE = new Map(); // key -> { value, expiresAt }
const IN_FLIGHT = new Map(); // key -> Promise
const MAX_L2_ITEM_BYTES = 1.6 * 1024 * 1024; // stay safely under 2 MB Runtime Cache item cap

let _cachedNamespace = null;
let _cachedEncKey = null;
let _runtimeCacheInstance = null;

function getCacheCryptoContext() {
  if (_cachedNamespace && _cachedEncKey) {
    return { namespace: _cachedNamespace, encKey: _cachedEncKey };
  }
  const seed = [
    process.env.GOOGLE_CLIENT_ID || '',
    process.env.GOOGLE_CLIENT_SECRET || '',
    process.env.GOOGLE_REFRESH_TOKEN || '',
    process.env.DRIVE_ROOT_FOLDER || 'Bills'
  ].join('|');
  const hash = crypto.createHash('sha256').update(seed).digest();
  _cachedEncKey = hash; // 32 bytes for AES-256-GCM
  _cachedNamespace = 'bv_' + hash.subarray(0, 10).toString('hex');
  return { namespace: _cachedNamespace, encKey: _cachedEncKey };
}

function getRuntimeCache() {
  if (_runtimeCacheInstance !== null) return _runtimeCacheInstance;
  try {
    const { namespace } = getCacheCryptoContext();
    _runtimeCacheInstance = getCache({ namespace });
  } catch {
    _runtimeCacheInstance = false;
  }
  return _runtimeCacheInstance;
}

function encryptForL2(value) {
  const { encKey } = getCacheCryptoContext();
  const plaintext = Buffer.from(JSON.stringify(value), 'utf8');
  if (plaintext.byteLength > MAX_L2_ITEM_BYTES) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]).toString('base64');
}

function decryptFromL2(encoded) {
  if (typeof encoded !== 'string' || encoded.length < 38) return null;
  try {
    const { encKey } = getCacheCryptoContext();
    const raw = Buffer.from(encoded, 'base64');
    if (raw.byteLength < 29) return null;
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const ciphertext = raw.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', encKey, iv);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(plaintext.toString('utf8'));
  } catch {
    return null;
  }
}

export function safeWaitUntil(promise) {
  if (!promise) return;
  const guarded = Promise.resolve(promise).catch((err) => {
    console.error('Background task error:', err?.message || err);
  });
  try {
    waitUntil(guarded);
  } catch {
    // Non-Vercel local runtime: promise still runs best-effort
  }
}

function l1Get(key) {
  const entry = L1_CACHE.get(key);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiresAt) {
    L1_CACHE.delete(key);
    return undefined;
  }
  return entry.value;
}

function l1Set(key, value, ttlSec) {
  L1_CACHE.set(key, { value, expiresAt: Date.now() + ttlSec * 1000 });
}

export async function cacheGet(key) {
  const mem = l1Get(key);
  if (mem !== undefined) return mem;

  const rc = getRuntimeCache();
  if (!rc) return undefined;
  try {
    const encrypted = await rc.get(key);
    if (!encrypted) return undefined;
    const decoded = decryptFromL2(encrypted);
    if (!decoded || typeof decoded !== 'object') return undefined;
    if (decoded.exp && Date.now() >= decoded.exp) return undefined;
    const remainingSec = decoded.exp
      ? Math.max(5, Math.floor((decoded.exp - Date.now()) / 1000))
      : 60;
    l1Set(key, decoded.v, Math.min(remainingSec, 300));
    return decoded.v;
  } catch {
    return undefined;
  }
}

export function cacheSet(key, value, ttlSec, tags = [], blocking = false) {
  l1Set(key, value, ttlSec);
  const rc = getRuntimeCache();
  if (!rc) return;
  const wrapped = { v: value, exp: Date.now() + ttlSec * 1000 };
  const encrypted = encryptForL2(wrapped);
  if (!encrypted) return;
  const op = rc.set(key, encrypted, { ttl: ttlSec, tags }).catch(() => {});
  if (blocking) return op;
  safeWaitUntil(op);
}

export function cacheDelete(key, blocking = false) {
  L1_CACHE.delete(key);
  const rc = getRuntimeCache();
  if (!rc) return;
  const op = rc.delete(key).catch(() => {});
  if (blocking) return op;
  safeWaitUntil(op);
}

function singleFlight(key, fn) {
  if (IN_FLIGHT.has(key)) return IN_FLIGHT.get(key);
  const p = Promise.resolve()
    .then(fn)
    .finally(() => {
      IN_FLIGHT.delete(key);
    });
  IN_FLIGHT.set(key, p);
  return p;
}

// ---------- Env & Input Helpers ----------
export function getEnvConfig() {
  const clientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
  const clientSecret = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
  const refreshToken = (process.env.GOOGLE_REFRESH_TOKEN || '').trim();
  const rootFolderName = (process.env.DRIVE_ROOT_FOLDER || 'Bills').trim() || 'Bills';
  const appPin = (process.env.APP_PIN || '').trim();

  const missing = [];
  if (!clientId) missing.push('GOOGLE_CLIENT_ID');
  if (!clientSecret) missing.push('GOOGLE_CLIENT_SECRET');
  if (!refreshToken) missing.push('GOOGLE_REFRESH_TOKEN');

  return {
    clientId,
    clientSecret,
    refreshToken,
    rootFolderName,
    appPin,
    missing,
    isConfigured: missing.length === 0,
    hasClientCreds: Boolean(clientId && clientSecret)
  };
}

export function verifyPin(request) {
  const { appPin } = getEnvConfig();
  if (!appPin) return { ok: true };
  const url = new URL(request.url);
  const provided = (request.headers.get('x-billvault-pin') || url.searchParams.get('pin') || '').trim();
  if (provided === appPin) return { ok: true };
  return {
    ok: false,
    response: Response.json(
      { error: 'Passcode required', code: 'PIN_REQUIRED' },
      { status: 401 }
    )
  };
}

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
    date: fullDate,
    pathString: `${safeRoot}/${safeFirm}/${year}/${monthFolder}/${fullDate}`
  };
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

function escapeQuery(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

// ---------- Cached Google OAuth Access Token ----------
const TOKEN_CACHE_KEY = 'oauth:access_token';

export function invalidateAccessToken() {
  cacheDelete(TOKEN_CACHE_KEY);
}

export async function getAccessToken(forceRefresh = false) {
  if (!forceRefresh) {
    const cached = await cacheGet(TOKEN_CACHE_KEY);
    if (cached && typeof cached === 'string') return cached;
  }

  return singleFlight('oauth:refresh', async () => {
    if (!forceRefresh) {
      const again = l1Get(TOKEN_CACHE_KEY);
      if (again && typeof again === 'string') return again;
    }

    const cfg = getEnvConfig();
    if (!cfg.isConfigured) {
      throw new Error(`Global Google Drive is not configured yet. Missing: ${cfg.missing.join(', ')}`);
    }

    const body = new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      refresh_token: cfg.refreshToken,
      grant_type: 'refresh_token'
    });

    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    });

    const data = await res.json();
    if (!res.ok || !data.access_token) {
      console.error('Failed to refresh Google Drive access token:', data);
      throw new Error(
        data.error_description ||
        data.error ||
        'Google refresh token expired or invalid. Re-generate GOOGLE_REFRESH_TOKEN via /api/auth/start.'
      );
    }

    // Google access tokens typically last 3600s; cache with a 5-minute safety margin
    const ttlSec = Math.max(120, Math.min(3300, (Number(data.expires_in) || 3600) - 300));
    cacheSet(TOKEN_CACHE_KEY, data.access_token, ttlSec, ['oauth']);
    return data.access_token;
  });
}

export async function driveFetch(token, url, options = {}) {
  const headers = new Headers(options.headers || {});
  headers.set('Authorization', `Bearer ${token}`);
  let res = await fetch(url, { ...options, headers });

  // Auto-recover once if a cached token was unexpectedly revoked/expired
  if (res.status === 401 && !options._retriedAuth) {
    invalidateAccessToken();
    try {
      const freshToken = await getAccessToken(true);
      const retryHeaders = new Headers(options.headers || {});
      retryHeaders.set('Authorization', `Bearer ${freshToken}`);
      res = await fetch(url, { ...options, headers: retryHeaders, _retriedAuth: true });
    } catch {
      // return original 401 response
    }
  }
  return res;
}

// ---------- Cached Drive Account Info ----------
const ACCOUNT_CACHE_KEY = 'drive:account_info';

export async function fetchDriveAccountInfo(token, { bypassCache = false } = {}) {
  if (!bypassCache) {
    const cached = await cacheGet(ACCOUNT_CACHE_KEY);
    if (cached) return cached;
  }
  try {
    const res = await driveFetch(token, `${DRIVE_API}/about?fields=user(displayName,emailAddress)`);
    if (!res.ok) return null;
    const data = await res.json();
    const info = {
      name: data.user?.displayName || 'Google Drive',
      email: data.user?.emailAddress || ''
    };
    cacheSet(ACCOUNT_CACHE_KEY, info, 86400, ['drive-meta']);
    return info;
  } catch {
    return null;
  }
}

// ---------- Persistent Cached Folder Hierarchy ----------
const FOLDER_TTL_SEC = 86400; // 24 hours

function folderCacheKey(parentId, name) {
  return `folder:${parentId}::${name}`;
}

export function invalidateFolderCache(parentId, name) {
  cacheDelete(folderCacheKey(parentId, name));
}

export function invalidateHierarchyCache(dateStr, rootFolderName = 'Bills', firmName = 'General') {
  const seg = getDateFolderSegments(dateStr, rootFolderName, firmName);
  cacheDelete(`hier:${seg.pathString}`);
  // Clear matching L1 folder entries so next ensureDateFolderHierarchy re-verifies from Drive
  for (const key of Array.from(L1_CACHE.keys())) {
    if (key.startsWith('folder:') || key.startsWith('hier:')) {
      L1_CACHE.delete(key);
    }
  }
}

export async function ensureFolder(token, name, parentId = 'root', localCache = null, bypassCache = false) {
  const cKey = folderCacheKey(parentId, name);
  if (!bypassCache && localCache?.has(cKey)) return localCache.get(cKey);

  if (!bypassCache) {
    const cached = await cacheGet(cKey);
    if (cached) {
      localCache?.set(cKey, cached);
      return cached;
    }
  }

  return singleFlight(bypassCache ? `${cKey}:fresh` : cKey, async () => {
    if (!bypassCache) {
      const again = l1Get(cKey);
      if (again) {
        localCache?.set(cKey, again);
        return again;
      }
    }

    const q = `name='${escapeQuery(name)}' and mimeType='application/vnd.google-apps.folder' and '${escapeQuery(parentId)}' in parents and trashed=false`;
    const searchRes = await driveFetch(
      token,
      `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=5&spaces=drive`
    );
    if (!searchRes.ok) {
      const txt = await searchRes.text();
      throw new Error(`Failed to query Drive folder "${name}": ${txt}`);
    }
    const searchData = await searchRes.json();
    if (searchData.files && searchData.files.length > 0) {
      const id = searchData.files[0].id;
      localCache?.set(cKey, id);
      cacheSet(cKey, id, FOLDER_TTL_SEC, ['drive-folders']);
      return id;
    }

    const createRes = await driveFetch(token, `${DRIVE_API}/files?fields=id,name`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        mimeType: 'application/vnd.google-apps.folder',
        parents: [parentId]
      })
    });
    if (!createRes.ok) {
      const txt = await createRes.text();
      throw new Error(`Failed to create Drive folder "${name}": ${txt}`);
    }
    const created = await createRes.json();
    localCache?.set(cKey, created.id);
    cacheSet(cKey, created.id, FOLDER_TTL_SEC, ['drive-folders']);
    return created.id;
  });
}

export async function ensureDateFolderHierarchy(
  token,
  dateStr,
  rootFolderName = 'Bills',
  firmName = 'General',
  localCache = null,
  { bypassCache = false } = {}
) {
  const seg = getDateFolderSegments(dateStr, rootFolderName, firmName);
  const hierKey = `hier:${seg.pathString}`;

  if (!bypassCache) {
    const cached = await cacheGet(hierKey);
    if (cached && cached.dateId && cached.firmId) {
      return cached;
    }
  }

  return singleFlight(bypassCache ? `${hierKey}:fresh` : hierKey, async () => {
    const memMap = localCache || new Map();
    const rootId = await ensureFolder(token, seg.root, 'root', memMap, bypassCache);
    const firmId = await ensureFolder(token, seg.firm, rootId, memMap, bypassCache);
    const yearId = await ensureFolder(token, seg.year, firmId, memMap, bypassCache);
    const monthId = await ensureFolder(token, seg.month, yearId, memMap, bypassCache);
    const dateId = await ensureFolder(token, seg.date, monthId, memMap, bypassCache);
    const result = {
      rootId,
      firmId,
      yearId,
      monthId,
      dateId,
      firm: seg.firm,
      pathString: seg.pathString
    };
    cacheSet(hierKey, result, FOLDER_TTL_SEC, ['drive-folders']);
    return result;
  });
}

// ---------- Batched Root File ID Discovery ----------
async function discoverRootFiles(token, rootFolderName = 'Bills', { bypassCache = false } = {}) {
  const cacheKey = `rootfiles:${rootFolderName}`;
  if (!bypassCache) {
    const cached = await cacheGet(cacheKey);
    if (cached && cached.rootId) return cached;
  }

  return singleFlight(cacheKey, async () => {
    const rootId = await ensureFolder(token, rootFolderName, 'root');
    const q = `(name='${INDEX_FILENAME}' or name='${AI_CONFIG_FILENAME}' or name='${PUSH_CONFIG_FILENAME}' or name='${USERS_CONFIG_FILENAME}') and '${escapeQuery(rootId)}' in parents and trashed=false`;
    const searchRes = await driveFetch(
      token,
      `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=10&spaces=drive`
    );
    if (!searchRes.ok) {
      const txt = await searchRes.text();
      throw new Error(`Failed to search Drive app files: ${txt}`);
    }
    const data = await searchRes.json();
    const filesByName = {};
    for (const f of (data.files || [])) {
      if (!filesByName[f.name]) filesByName[f.name] = f.id;
    }
    const result = {
      rootId,
      indexFileId: filesByName[INDEX_FILENAME] || null,
      aiConfigFileId: filesByName[AI_CONFIG_FILENAME] || null,
      pushConfigFileId: filesByName[PUSH_CONFIG_FILENAME] || null,
      usersConfigFileId: filesByName[USERS_CONFIG_FILENAME] || null
    };
    // Cache file IDs for 15 minutes (invalidated/updated whenever a file is created)
    cacheSet(cacheKey, result, 900, ['drive-meta']);
    return result;
  });
}

function updateCachedRootFileId(rootFolderName, field, fileId, rootId = null) {
  const cacheKey = `rootfiles:${rootFolderName}`;
  const current = l1Get(cacheKey) || (rootId ? { rootId } : null);
  if (current) {
    cacheSet(cacheKey, { ...current, [field]: fileId }, 900, ['drive-meta']);
  } else {
    cacheDelete(cacheKey);
  }
}

// ---------- Bills Index (Cached + Fast Normalized) ----------
function normalizeBillsList(rawBills, rootFolderName) {
  return (Array.isArray(rawBills) ? rawBills : [])
    .map(b => {
      const safeFirm = normalizeFirmName(b.firm);
      return {
        ...b,
        firm: safeFirm,
        firmId: b.firmId || null,
        dueDate: b.dueDate || '',
        paid: Boolean(b.paid),
        paidAt: b.paidAt || null,
        enteredDate: b.enteredDate || (b.createdAt ? String(b.createdAt).slice(0, 10) : b.date),
        folderPath: b.folderPath || getDateFolderSegments(b.date, rootFolderName, safeFirm).pathString
      };
    })
    .sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || ''));
}

export async function loadBillsIndex(
  token,
  rootFolderName = 'Bills',
  { bypassCache = false, skipIndexCache = false } = {}
) {
  const idxCacheKey = `bills_index:${rootFolderName}`;
  if (!bypassCache && !skipIndexCache) {
    const cached = await cacheGet(idxCacheKey);
    if (cached && Array.isArray(cached.bills)) {
      return cached;
    }
  }

  return singleFlight(bypassCache || skipIndexCache ? `${idxCacheKey}:fresh` : idxCacheKey, async () => {
    const rootFiles = await discoverRootFiles(token, rootFolderName, { bypassCache });
    if (!rootFiles.indexFileId) {
      const empty = { bills: [], rootFolderId: rootFiles.rootId, indexFileId: null };
      cacheSet(idxCacheKey, empty, 180, ['bills-index']);
      return empty;
    }

    let dlRes = await driveFetch(token, `${DRIVE_API}/files/${rootFiles.indexFileId}?alt=media`);
    // If cached fileId was deleted externally, rediscover once
    if (dlRes.status === 404 && !bypassCache) {
      const refreshed = await discoverRootFiles(token, rootFolderName, { bypassCache: true });
      if (!refreshed.indexFileId) {
        const empty = { bills: [], rootFolderId: refreshed.rootId, indexFileId: null };
        cacheSet(idxCacheKey, empty, 180, ['bills-index']);
        return empty;
      }
      rootFiles.indexFileId = refreshed.indexFileId;
      dlRes = await driveFetch(token, `${DRIVE_API}/files/${rootFiles.indexFileId}?alt=media`);
    }

    if (!dlRes.ok) {
      throw new Error('Failed to read bills-index.json from Google Drive.');
    }
    const parsed = await dlRes.json();
    const bills = normalizeBillsList(parsed?.bills, rootFolderName);
    const result = { bills, rootFolderId: rootFiles.rootId, indexFileId: rootFiles.indexFileId };
    cacheSet(idxCacheKey, result, 300, ['bills-index']);
    return result;
  });
}

export async function saveBillsIndex(token, bills, rootFolderName = 'Bills', existingIndexFileId = null) {
  const rootId = await ensureFolder(token, rootFolderName, 'root');
  // Compact JSON saves ~40% transfer/parse overhead on Drive
  const payload = JSON.stringify({
    version: 1,
    updatedAt: new Date().toISOString(),
    rootFolderName,
    bills
  });

  let indexId = existingIndexFileId;
  if (!indexId) {
    const rootFiles = await discoverRootFiles(token, rootFolderName);
    if (rootFiles.indexFileId) indexId = rootFiles.indexFileId;
  }

  let savedId = null;
  if (indexId) {
    const res = await driveFetch(
      token,
      `${DRIVE_UPLOAD_API}/files/${indexId}?uploadType=media&fields=id`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: payload
      }
    );
    if (res.ok) savedId = indexId;
  }

  if (!savedId) {
    const boundary = 'billvault_index_' + Date.now().toString(36);
    const metadata = {
      name: INDEX_FILENAME,
      mimeType: 'application/json',
      parents: [rootId],
      appProperties: { billVaultIndex: 'true' }
    };
    const multipartBody =
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${payload}\r\n` +
      `--${boundary}--`;

    const res = await driveFetch(
      token,
      `${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id`,
      {
        method: 'POST',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body: multipartBody
      }
    );
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`Failed to save bills index to Drive: ${txt}`);
    }
    const created = await res.json();
    savedId = created.id;
    updateCachedRootFileId(rootFolderName, 'indexFileId', savedId, rootId);
  }

  // Immediately write-through to L1 + L2 so subsequent reads are both instant and 100% up-to-date
  const idxCacheKey = `bills_index:${rootFolderName}`;
  await cacheSet(
    idxCacheKey,
    { bills, rootFolderId: rootId, indexFileId: savedId },
    300,
    ['bills-index'],
    true
  );

  return savedId;
}

export async function moveFileToDateFolder(
  token,
  fileId,
  oldParentId,
  newDate,
  rootFolderName = 'Bills',
  firmName = 'General',
  preResolvedHierarchy = null
) {
  const hierarchy = preResolvedHierarchy || await ensureDateFolderHierarchy(token, newDate, rootFolderName, firmName);
  if (oldParentId && oldParentId === hierarchy.dateId) {
    return { firmId: hierarchy.firmId, folderId: hierarchy.dateId, folderPath: hierarchy.pathString };
  }
  const params = new URLSearchParams({
    addParents: hierarchy.dateId,
    fields: 'id,parents'
  });
  if (oldParentId) params.set('removeParents', oldParentId);

  const res = await driveFetch(token, `${DRIVE_API}/files/${fileId}?${params.toString()}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({})
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Failed to move Drive file: ${txt}`);
  }
  return { firmId: hierarchy.firmId, folderId: hierarchy.dateId, folderPath: hierarchy.pathString };
}

export async function trashFile(token, fileId) {
  const res = await driveFetch(token, `${DRIVE_API}/files/${fileId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ trashed: true })
  });
  if (!res.ok && res.status !== 404) {
    const txt = await res.text();
    throw new Error(`Failed to trash Drive file: ${txt}`);
  }
}

export async function rebuildIndexFromDrive(token, rootFolderName = 'Bills') {
  const q = `appProperties has { key='billVault' and value='true' } and trashed=false`;
  const allFiles = [];
  let pageToken = '';

  do {
    const params = new URLSearchParams({
      q,
      fields: 'nextPageToken,files(id,name,mimeType,size,webViewLink,parents,appProperties,createdTime)',
      pageSize: '500'
    });
    if (pageToken) params.set('pageToken', pageToken);
    const res = await driveFetch(token, `${DRIVE_API}/files?${params.toString()}`);
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`Failed to scan Google Drive: ${txt}`);
    }
    const data = await res.json();
    if (Array.isArray(data.files)) allFiles.push(...data.files);
    pageToken = data.nextPageToken || '';
  } while (pageToken);

  const map = new Map();
  for (const f of allFiles) {
    const p = f.appProperties || {};
    const billId = p.billId || f.id;
    const date = p.billDate || (f.createdTime || '').slice(0, 10);
    const firm = normalizeFirmName(p.billFirm);
    const dueDate = p.dueDate || '';
    const enteredDate = p.enteredDate || (f.createdTime || '').slice(0, 10) || date;
    const seg = getDateFolderSegments(date, rootFolderName, firm);
    if (!map.has(billId)) {
      map.set(billId, {
        id: billId,
        firm,
        date,
        dueDate,
        enteredDate,
        vendor: p.billVendor || f.name,
        amount: Number(p.billAmount) || 0,
        currency: p.billCurrency || 'INR',
        category: p.billCategory || 'other',
        notes: '',
        folderId: (f.parents && f.parents[0]) || null,
        folderPath: seg.pathString,
        files: [],
        createdAt: f.createdTime || new Date().toISOString(),
        updatedAt: f.createdTime || new Date().toISOString()
      });
    }
    map.get(billId).files.push({
      id: f.id,
      driveFileId: f.id,
      name: f.name,
      originalName: f.name,
      mimeType: f.mimeType || 'application/octet-stream',
      size: Number(f.size) || 0,
      webViewLink: f.webViewLink || `https://drive.google.com/file/d/${f.id}/view`,
      folderId: (f.parents && f.parents[0]) || null,
      folderPath: seg.pathString
    });
  }

  const rebuilt = Array.from(map.values()).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  await saveBillsIndex(token, rebuilt, rootFolderName);
  return rebuilt;
}

// ---------- Cached Gemini AI Configuration ----------
export function getEnvGeminiKey() {
  return (
    process.env.GEMINI_API_KEY ||
    process.env.GOOGLE_API_KEY ||
    process.env.GOOGLE_AI_API_KEY ||
    process.env.GOOGLE_GENERATIVE_AI_API_KEY ||
    process.env.GEMINI_KEY ||
    ''
  ).trim();
}

export async function loadServerAiConfig(token, rootFolderName = 'Bills', { bypassCache = false } = {}) {
  const aiCacheKey = `ai_config:${rootFolderName}`;
  if (!bypassCache) {
    const cached = await cacheGet(aiCacheKey);
    if (cached !== undefined) return cached;
  }

  return singleFlight(bypassCache ? `${aiCacheKey}:fresh` : aiCacheKey, async () => {
    const rootFiles = await discoverRootFiles(token, rootFolderName, { bypassCache });
    if (!rootFiles.aiConfigFileId) {
      cacheSet(aiCacheKey, null, 1800, ['ai-config']);
      return null;
    }

    const dlRes = await driveFetch(token, `${DRIVE_API}/files/${rootFiles.aiConfigFileId}?alt=media`);
    if (!dlRes.ok) {
      cacheSet(aiCacheKey, null, 60, ['ai-config']);
      return null;
    }
    const parsed = await dlRes.json();
    const result = { ...parsed, _fileId: rootFiles.aiConfigFileId };
    cacheSet(aiCacheKey, result, 1800, ['ai-config']);
    return result;
  });
}

export async function saveServerAiConfig(token, configObj, rootFolderName = 'Bills', existingFileId = null) {
  const rootId = await ensureFolder(token, rootFolderName, 'root');
  let fileId = existingFileId || configObj._fileId || null;
  if (!fileId) {
    const existing = await loadServerAiConfig(token, rootFolderName, { bypassCache: true });
    if (existing?._fileId) fileId = existing._fileId;
  }

  const cleanObj = {
    geminiApiKey: configObj.geminiApiKey || '',
    verifiedModel: configObj.verifiedModel || 'gemini-3.8-flash',
    precisionMode: configObj.precisionMode || 'high',
    updatedAt: configObj.updatedAt || new Date().toISOString()
  };
  const payload = JSON.stringify(cleanObj);

  let savedId = null;
  if (fileId) {
    const res = await driveFetch(
      token,
      `${DRIVE_UPLOAD_API}/files/${fileId}?uploadType=media&fields=id`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: payload
      }
    );
    if (res.ok) savedId = fileId;
  }

  if (!savedId) {
    const boundary = 'billvault_aiconf_' + Date.now().toString(36);
    const metadata = {
      name: AI_CONFIG_FILENAME,
      mimeType: 'application/json',
      parents: [rootId],
      appProperties: { billVaultAiConfig: 'true' }
    };
    const multipartBody =
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${payload}\r\n` +
      `--${boundary}--`;

    const res = await driveFetch(
      token,
      `${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id`,
      {
        method: 'POST',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body: multipartBody
      }
    );
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`Failed to save AI configuration to Google Drive: ${txt}`);
    }
    const created = await res.json();
    savedId = created.id;
    updateCachedRootFileId(rootFolderName, 'aiConfigFileId', savedId, rootId);
  }

  // Immediately update AI config cache so next /api/extract uses it with 0 Drive calls
  await cacheSet(
    `ai_config:${rootFolderName}`,
    { ...cleanObj, _fileId: savedId },
    1800,
    ['ai-config'],
    true
  );
  // Clear cached runtime model selection when config changes
  cacheDelete(`ai_working_model:high`);
  cacheDelete(`ai_working_model:pro`);

  return savedId;
}

export async function resolveGeminiConfig(getTokenFn = null, rootFolderName = 'Bills', { bypassCache = false } = {}) {
  const envKey = getEnvGeminiKey();
  const aiCacheKey = `ai_config:${rootFolderName}`;

  // Fast path: check L1/L2 cache BEFORE even requesting an OAuth token!
  if (!bypassCache) {
    const cachedDriveConf = await cacheGet(aiCacheKey);
    if (cachedDriveConf !== undefined) {
      return {
        apiKey: cachedDriveConf?.geminiApiKey || envKey || '',
        verifiedModel: cachedDriveConf?.verifiedModel || null,
        precisionMode: cachedDriveConf?.precisionMode || 'high'
      };
    }
  }

  let driveConf = null;
  if (getTokenFn) {
    try {
      const token = await getTokenFn();
      driveConf = await loadServerAiConfig(token, rootFolderName, { bypassCache });
    } catch {
      // ignore
    }
  }
  return {
    apiKey: driveConf?.geminiApiKey || envKey || '',
    verifiedModel: driveConf?.verifiedModel || null,
    precisionMode: driveConf?.precisionMode || 'high'
  };
}

// Fast runtime working-model cache so broken/404 slugs are never retried on every scan
export async function getCachedWorkingModel(precisionMode = 'high') {
  return await cacheGet(`ai_working_model:${precisionMode}`);
}

export function setCachedWorkingModel(precisionMode = 'high', modelId) {
  if (!modelId) return;
  cacheSet(`ai_working_model:${precisionMode}`, modelId, 21600, ['ai-model']);
}

// ---------- Push Config (Cached) ----------
export async function loadPushConfig(token, rootFolderName = 'Bills', { bypassCache = false } = {}) {
  const pushCacheKey = `push_config:${rootFolderName}`;
  if (!bypassCache) {
    const cached = await cacheGet(pushCacheKey);
    if (cached !== undefined) return cached;
  }

  const rootFiles = await discoverRootFiles(token, rootFolderName, { bypassCache });
  if (!rootFiles.pushConfigFileId) {
    cacheSet(pushCacheKey, null, 300, ['push-config']);
    return null;
  }

  const dlRes = await driveFetch(token, `${DRIVE_API}/files/${rootFiles.pushConfigFileId}?alt=media`);
  if (!dlRes.ok) return null;
  const parsed = await dlRes.json();
  const result = { ...parsed, _fileId: rootFiles.pushConfigFileId };
  cacheSet(pushCacheKey, result, 600, ['push-config']);
  return result;
}

export async function savePushConfig(token, configObj, rootFolderName = 'Bills', existingFileId = null) {
  const rootId = await ensureFolder(token, rootFolderName, 'root');
  let fileId = existingFileId || configObj._fileId || null;
  if (!fileId) {
    const existing = await loadPushConfig(token, rootFolderName, { bypassCache: true });
    if (existing?._fileId) fileId = existing._fileId;
  }

  const cleanObj = { ...configObj };
  delete cleanObj._fileId;
  cleanObj.updatedAt = new Date().toISOString();
  const payload = JSON.stringify(cleanObj);

  let savedId = null;
  if (fileId) {
    const res = await driveFetch(
      token,
      `${DRIVE_UPLOAD_API}/files/${fileId}?uploadType=media&fields=id`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: payload
      }
    );
    if (res.ok) savedId = fileId;
  }

  if (!savedId) {
    const boundary = 'billvault_push_' + Date.now().toString(36);
    const metadata = {
      name: PUSH_CONFIG_FILENAME,
      mimeType: 'application/json',
      parents: [rootId],
      appProperties: { billVaultPushConfig: 'true' }
    };
    const multipartBody =
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${payload}\r\n` +
      `--${boundary}--`;

    const res = await driveFetch(
      token,
      `${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id`,
      {
        method: 'POST',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body: multipartBody
      }
    );
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`Failed to save push config to Google Drive: ${txt}`);
    }
    const created = await res.json();
    savedId = created.id;
    updateCachedRootFileId(rootFolderName, 'pushConfigFileId', savedId, rootId);
  }

  cacheSet(`push_config:${rootFolderName}`, { ...cleanObj, _fileId: savedId }, 600, ['push-config']);
  return savedId;
}

// ---------- Users & Roles Config (Encrypted L2 Cache + Instant Write-Through) ----------
export async function loadUsersConfig(token, rootFolderName = 'Bills', { bypassCache = false } = {}) {
  const usersCacheKey = `users_config:${rootFolderName}`;
  if (!bypassCache) {
    const cached = await cacheGet(usersCacheKey);
    if (cached && Array.isArray(cached.users)) {
      return cached;
    }
  }

  return singleFlight(bypassCache ? `${usersCacheKey}:fresh` : usersCacheKey, async () => {
    const rootFiles = await discoverRootFiles(token, rootFolderName, { bypassCache });
    if (!rootFiles.usersConfigFileId) {
      const empty = { version: 1, updatedAt: null, users: [], _fileId: null };
      cacheSet(usersCacheKey, empty, 60, ['users-config']);
      return empty;
    }

    let dlRes = await driveFetch(token, `${DRIVE_API}/files/${rootFiles.usersConfigFileId}?alt=media`);
    if (dlRes.status === 404 && !bypassCache) {
      const refreshed = await discoverRootFiles(token, rootFolderName, { bypassCache: true });
      if (!refreshed.usersConfigFileId) {
        const empty = { version: 1, updatedAt: null, users: [], _fileId: null };
        cacheSet(usersCacheKey, empty, 60, ['users-config']);
        return empty;
      }
      rootFiles.usersConfigFileId = refreshed.usersConfigFileId;
      dlRes = await driveFetch(token, `${DRIVE_API}/files/${rootFiles.usersConfigFileId}?alt=media`);
    }

    if (!dlRes.ok) {
      throw new Error('Failed to read billvault-users.json from Google Drive.');
    }

    const parsed = await dlRes.json();
    const users = Array.isArray(parsed?.users) ? parsed.users : [];
    const result = {
      version: parsed?.version || 1,
      updatedAt: parsed?.updatedAt || null,
      users,
      _fileId: rootFiles.usersConfigFileId
    };
    cacheSet(usersCacheKey, result, 60, ['users-config']);
    return result;
  });
}

export async function saveUsersConfig(token, users, rootFolderName = 'Bills', existingFileId = null) {
  const rootId = await ensureFolder(token, rootFolderName, 'root');
  let fileId = existingFileId || null;
  if (!fileId) {
    const rootFiles = await discoverRootFiles(token, rootFolderName);
    if (rootFiles.usersConfigFileId) fileId = rootFiles.usersConfigFileId;
  }

  const now = new Date().toISOString();
  const cleanUsers = Array.isArray(users) ? users : [];
  const payload = JSON.stringify({
    version: 1,
    updatedAt: now,
    users: cleanUsers
  });

  let savedId = null;
  if (fileId) {
    const res = await driveFetch(
      token,
      `${DRIVE_UPLOAD_API}/files/${fileId}?uploadType=media&fields=id`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: payload
      }
    );
    if (res.ok) savedId = fileId;
  }

  if (!savedId) {
    const boundary = 'billvault_users_' + Date.now().toString(36);
    const metadata = {
      name: USERS_CONFIG_FILENAME,
      mimeType: 'application/json',
      parents: [rootId],
      appProperties: { billVaultUsers: 'true' }
    };
    const multipartBody =
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${payload}\r\n` +
      `--${boundary}--`;

    const res = await driveFetch(
      token,
      `${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id`,
      {
        method: 'POST',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body: multipartBody
      }
    );
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`Failed to save users config to Google Drive: ${txt}`);
    }
    const created = await res.json();
    savedId = created.id;
    updateCachedRootFileId(rootFolderName, 'usersConfigFileId', savedId, rootId);
  }

  // Write-through synchronously to L1 + L2 so revocations & role updates take effect immediately
  await cacheSet(
    `users_config:${rootFolderName}`,
    { version: 1, updatedAt: now, users: cleanUsers, _fileId: savedId },
    60,
    ['users-config'],
    true
  );

  return savedId;
}
