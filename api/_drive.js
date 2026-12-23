// Shared server-side Google Drive v3 client using Global Vercel Environment Variables

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const INDEX_FILENAME = 'bills-index.json';
const AI_CONFIG_FILENAME = 'billvault-ai-config.json';
const PUSH_CONFIG_FILENAME = 'billvault-push-config.json';

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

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

export async function getAccessToken() {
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
  return data.access_token;
}

export async function driveFetch(token, url, options = {}) {
  const headers = new Headers(options.headers || {});
  headers.set('Authorization', `Bearer ${token}`);
  const res = await fetch(url, { ...options, headers });
  return res;
}

export async function fetchDriveAccountInfo(token) {
  try {
    const res = await driveFetch(token, `${DRIVE_API}/about?fields=user(displayName,emailAddress)`);
    if (!res.ok) return null;
    const data = await res.json();
    return {
      name: data.user?.displayName || 'Google Drive',
      email: data.user?.emailAddress || ''
    };
  } catch {
    return null;
  }
}

export async function ensureFolder(token, name, parentId = 'root', localCache = new Map()) {
  const key = `${parentId}::${name}`;
  if (localCache.has(key)) return localCache.get(key);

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
    localCache.set(key, id);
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
  localCache.set(key, created.id);
  return created.id;
}

export async function ensureDateFolderHierarchy(token, dateStr, rootFolderName = 'Bills', firmName = 'General', localCache = new Map()) {
  const seg = getDateFolderSegments(dateStr, rootFolderName, firmName);
  const rootId = await ensureFolder(token, seg.root, 'root', localCache);
  const firmId = await ensureFolder(token, seg.firm, rootId, localCache);
  const yearId = await ensureFolder(token, seg.year, firmId, localCache);
  const monthId = await ensureFolder(token, seg.month, yearId, localCache);
  const dateId = await ensureFolder(token, seg.date, monthId, localCache);
  return {
    rootId,
    firmId,
    yearId,
    monthId,
    dateId,
    firm: seg.firm,
    pathString: seg.pathString
  };
}

export async function loadBillsIndex(token, rootFolderName = 'Bills') {
  const localCache = new Map();
  const rootId = await ensureFolder(token, rootFolderName, 'root', localCache);
  const q = `name='${INDEX_FILENAME}' and '${escapeQuery(rootId)}' in parents and trashed=false`;
  const searchRes = await driveFetch(
    token,
    `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=5`
  );
  if (!searchRes.ok) {
    const txt = await searchRes.text();
    throw new Error(`Failed to search Drive index: ${txt}`);
  }
  const data = await searchRes.json();
  if (!data.files || data.files.length === 0) {
    return { bills: [], rootFolderId: rootId, indexFileId: null };
  }

  const indexFileId = data.files[0].id;
  const dlRes = await driveFetch(token, `${DRIVE_API}/files/${indexFileId}?alt=media`);
  if (!dlRes.ok) {
    throw new Error('Failed to read bills-index.json from Google Drive.');
  }
  const parsed = await dlRes.json();
  const bills = (Array.isArray(parsed?.bills) ? parsed.bills : [])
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

  return { bills, rootFolderId: rootId, indexFileId };
}

export async function saveBillsIndex(token, bills, rootFolderName = 'Bills', existingIndexFileId = null) {
  const rootId = await ensureFolder(token, rootFolderName, 'root');
  const payload = JSON.stringify({
    version: 1,
    updatedAt: new Date().toISOString(),
    rootFolderName,
    bills
  }, null, 2);

  let indexId = existingIndexFileId;
  if (!indexId) {
    const q = `name='${INDEX_FILENAME}' and '${escapeQuery(rootId)}' in parents and trashed=false`;
    const searchRes = await driveFetch(token, `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id)&pageSize=5`);
    if (searchRes.ok) {
      const data = await searchRes.json();
      if (data.files?.length) indexId = data.files[0].id;
    }
  }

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
    if (res.ok) return indexId;
  }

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
  return created.id;
}

export async function moveFileToDateFolder(token, fileId, oldParentId, newDate, rootFolderName = 'Bills', firmName = 'General') {
  const hierarchy = await ensureDateFolderHierarchy(token, newDate, rootFolderName, firmName);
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
  const url = `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id,name,mimeType,size,webViewLink,parents,appProperties,createdTime)&pageSize=500`;
  const res = await driveFetch(token, url);
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Failed to scan Google Drive: ${txt}`);
  }
  const data = await res.json();
  const map = new Map();

  for (const f of (data.files || [])) {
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

export async function loadServerAiConfig(token, rootFolderName = 'Bills') {
  const rootId = await ensureFolder(token, rootFolderName, 'root');
  const q = `name='${AI_CONFIG_FILENAME}' and '${escapeQuery(rootId)}' in parents and trashed=false`;
  const searchRes = await driveFetch(
    token,
    `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=5`
  );
  if (!searchRes.ok) return null;
  const data = await searchRes.json();
  if (!data.files || data.files.length === 0) return null;

  const fileId = data.files[0].id;
  const dlRes = await driveFetch(token, `${DRIVE_API}/files/${fileId}?alt=media`);
  if (!dlRes.ok) return null;
  const parsed = await dlRes.json();
  return { ...parsed, _fileId: fileId };
}

export async function saveServerAiConfig(token, configObj, rootFolderName = 'Bills') {
  const rootId = await ensureFolder(token, rootFolderName, 'root');
  const existing = await loadServerAiConfig(token, rootFolderName);
  const payload = JSON.stringify(
    {
      geminiApiKey: configObj.geminiApiKey || '',
      verifiedModel: configObj.verifiedModel || 'gemini-3.8-flash',
      precisionMode: configObj.precisionMode || 'high',
      updatedAt: configObj.updatedAt || new Date().toISOString()
    },
    null,
    2
  );

  if (existing?._fileId) {
    const res = await driveFetch(
      token,
      `${DRIVE_UPLOAD_API}/files/${existing._fileId}?uploadType=media&fields=id`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: payload
      }
    );
    if (res.ok) return existing._fileId;
  }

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
  return created.id;
}

export async function resolveGeminiConfig(getTokenFn = null, rootFolderName = 'Bills') {
  const envKey = getEnvGeminiKey();
  let driveConf = null;
  if (getTokenFn) {
    try {
      const token = await getTokenFn();
      driveConf = await loadServerAiConfig(token, rootFolderName);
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

export async function loadPushConfig(token, rootFolderName = 'Bills') {
  const rootId = await ensureFolder(token, rootFolderName, 'root');
  const q = `name='${PUSH_CONFIG_FILENAME}' and '${escapeQuery(rootId)}' in parents and trashed=false`;
  const searchRes = await driveFetch(
    token,
    `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=5`
  );
  if (!searchRes.ok) return null;
  const data = await searchRes.json();
  if (!data.files || data.files.length === 0) return null;

  const fileId = data.files[0].id;
  const dlRes = await driveFetch(token, `${DRIVE_API}/files/${fileId}?alt=media`);
  if (!dlRes.ok) return null;
  const parsed = await dlRes.json();
  return { ...parsed, _fileId: fileId };
}

export async function savePushConfig(token, configObj, rootFolderName = 'Bills', existingFileId = null) {
  const rootId = await ensureFolder(token, rootFolderName, 'root');
  let fileId = existingFileId || configObj._fileId || null;
  if (!fileId) {
    const existing = await loadPushConfig(token, rootFolderName);
    if (existing?._fileId) fileId = existing._fileId;
  }

  const cleanObj = { ...configObj };
  delete cleanObj._fileId;
  cleanObj.updatedAt = new Date().toISOString();
  const payload = JSON.stringify(cleanObj, null, 2);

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
    if (res.ok) return fileId;
  }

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
  return created.id;
}
