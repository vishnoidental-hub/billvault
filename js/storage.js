// Global Google Drive API Client (talks to Vercel /api/* endpoints — zero per-device Google login)
// Optimized with:
// - Single-request bootstrap (1 API call instead of /api/status + /api/bills waterfall)
// - Instant local snapshot hydration (Stale-While-Revalidate boot in <20ms)
// - Parallel multi-file uploads + Drive folderId reuse (skips 5 folder queries per repeat date/page)
// - Fast PATCH endpoint for Mark Paid / Unpaid
// - Client-side LRU Blob cache for 0ms repeat receipt previews
import { generateId, loadSavedPin, savePin, normalizeFirmName } from './config.js';
import { resizeImageFile } from './bill-scanner.js';

const MAX_DIRECT_UPLOAD_BYTES = 3.8 * 1024 * 1024; // stay safely under Vercel 4.5 MB body limit
const SNAPSHOT_CACHE_KEY = 'billvault_snapshot_v2';
const MAX_BLOB_CACHE_ITEMS = 15;

/**
 * Optimizes bulky camera photos (> 1.1 MB or > 2048px) so Drive archival uploads are 3-5x faster
 * while keeping printed invoice details sharp.
 */
async function optimizeUploadImage(file) {
  if (!file || !(file.type || '').startsWith('image/') || file.type === 'image/svg+xml') {
    return file;
  }
  const newName = (file.name || 'receipt.jpg').replace(/\.[^.]+$/, '') + '.jpg';
  return resizeImageFile(file, {
    maxDim: 2048,
    quality: 0.84,
    skipUnderBytes: 900 * 1024,
    outName: newName
  });
}

export class StorageManager {
  constructor(settings) {
    this.settings = settings;
    this.bills = [];
    this.configured = false;
    this.hasClientCreds = false;
    this.missingEnv = [];
    this.pinRequired = false;
    this.pinUnlocked = true;
    this.rootFolderName = 'Bills';
    this.rootFolderId = null;
    this.account = null;
    this.aiVisionConfigured = false;
    this.aiModel = null;
    this.aiPrecisionMode = 'high';
    this.lastError = null;
    this._fileBlobCache = new Map(); // driveFileId -> Blob (LRU)
    this._purgeLegacyLocalVault();
  }

  _purgeLegacyLocalVault() {
    try {
      localStorage.removeItem('billvault_demo_seeded_v1');
      sessionStorage.removeItem('billvault_gis_token_v1');
      if (typeof indexedDB !== 'undefined' && indexedDB.deleteDatabase) {
        indexedDB.deleteDatabase('billvault_local_db_v1');
      }
    } catch {
      // ignore
    }
  }

  /**
   * Synchronously hydrates last-known Drive snapshot from localStorage for instant (<20ms) app boot.
   * Returns true if cached bills/status were hydrated.
   */
  hydrateFromCache() {
    try {
      const raw = localStorage.getItem(SNAPSHOT_CACHE_KEY);
      if (!raw) return false;
      const snap = JSON.parse(raw);
      if (!snap || !snap.configured) return false;
      // Never hydrate protected bills if PIN is required and not saved on this device
      if (snap.pinRequired && !loadSavedPin()) return false;

      this.configured = Boolean(snap.configured);
      this.hasClientCreds = Boolean(snap.hasClientCreds);
      this.missingEnv = Array.isArray(snap.missingEnv) ? snap.missingEnv : [];
      this.pinRequired = Boolean(snap.pinRequired);
      this.pinUnlocked = true;
      this.rootFolderName = snap.rootFolderName || 'Bills';
      this.rootFolderId = snap.rootFolderId || null;
      this.account = snap.account || null;
      this.aiVisionConfigured = Boolean(snap.aiVisionConfigured);
      this.aiModel = snap.aiModel || null;
      this.aiPrecisionMode = snap.aiPrecisionMode || 'high';
      this.bills = Array.isArray(snap.bills) ? snap.bills : [];
      return true;
    } catch {
      return false;
    }
  }

  _persistSnapshot() {
    try {
      if (!this.configured || !this.pinUnlocked) return;
      const snap = {
        savedAt: Date.now(),
        configured: this.configured,
        hasClientCreds: this.hasClientCreds,
        missingEnv: this.missingEnv,
        pinRequired: this.pinRequired,
        rootFolderName: this.rootFolderName,
        rootFolderId: this.rootFolderId,
        account: this.account,
        aiVisionConfigured: this.aiVisionConfigured,
        aiModel: this.aiModel,
        aiPrecisionMode: this.aiPrecisionMode,
        bills: this.bills
      };
      localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify(snap));
    } catch {
      // Ignore quota exceeded
    }
  }

  _clearSnapshot() {
    try {
      localStorage.removeItem(SNAPSHOT_CACHE_KEY);
    } catch {}
  }

  updateSettings(settings) {
    this.settings = settings;
  }

  _headers(extra = {}) {
    const headers = { ...extra };
    const pin = loadSavedPin();
    if (pin) headers['x-billvault-pin'] = pin;
    return headers;
  }

  isDriveConnected() {
    return this.configured && this.pinUnlocked && !this.lastError;
  }

  getUser() {
    return this.account;
  }

  async unlockWithPin(pin) {
    savePin(pin);
    await this.loadBills({ forceRefresh: true });
    return this.pinUnlocked;
  }

  /**
   * Single-request bootstrap: fetches Drive status, AI Vision config, account info, and bills in 1 round-trip.
   */
  async loadBills({ forceRefresh = false } = {}) {
    this.lastError = null;
    const endpoint = forceRefresh ? '/api/bills?refresh=1' : '/api/bills';
    const res = await fetch(endpoint, { headers: this._headers() });
    let data = {};
    try {
      data = await res.json();
    } catch {
      throw new Error('Could not reach BillVault server API.');
    }

    if (res.status === 401 && data.code === 'PIN_REQUIRED') {
      this.configured = Boolean(data.configured);
      this.hasClientCreds = Boolean(data.hasClientCreds);
      this.missingEnv = Array.isArray(data.missing) ? data.missing : [];
      this.rootFolderName = data.rootFolderName || this.rootFolderName;
      this.pinRequired = true;
      this.pinUnlocked = false;
      this.bills = [];
      this._clearSnapshot();
      return this.bills;
    }

    if (!res.ok) {
      this.lastError = data.error || 'Failed to load bills from global Google Drive.';
      throw new Error(this.lastError);
    }

    this.configured = Boolean(data.configured);
    this.hasClientCreds = Boolean(data.hasClientCreds);
    this.missingEnv = Array.isArray(data.missing) ? data.missing : [];
    this.pinRequired = Boolean(data.pinRequired);
    this.pinUnlocked = !this.pinRequired || data.pinValid !== false;
    this.rootFolderName = data.rootFolderName || this.rootFolderName;
    this.rootFolderId = data.rootFolderId || null;
    this.account = data.account || null;
    this.aiVisionConfigured = Boolean(data.aiVisionConfigured);
    this.aiModel = data.aiModel || null;
    this.aiPrecisionMode = data.aiPrecisionMode || 'high';
    this.bills = Array.isArray(data.bills) ? data.bills : [];

    this._persistSnapshot();
    return this.bills;
  }

  /**
   * Finds an existing Drive folderId & firmId for a (firm, date) pair from loaded bills
   * so /api/upload skips all 5 sequential Google Drive folder lookups!
   */
  _findFolderHint(firmName, dateStr) {
    const targetFirm = normalizeFirmName(firmName).toLowerCase();
    let folderId = null;
    let firmId = null;
    let folderPath = null;
    for (const b of this.bills) {
      if (normalizeFirmName(b.firm).toLowerCase() === targetFirm) {
        if (!firmId && b.firmId) firmId = b.firmId;
        if (b.date === dateStr && b.folderId) {
          folderId = b.folderId;
          folderPath = b.folderPath || null;
          if (b.firmId) firmId = b.firmId;
          break;
        }
      }
    }
    return { folderId, firmId, folderPath };
  }

  async _uploadSingleFile(rawFile, billMeta, index, folderHint, onProgress) {
    const file = await optimizeUploadImage(rawFile);

    if (file.size <= MAX_DIRECT_UPLOAD_BYTES) {
      const form = new FormData();
      form.append('file', file);
      form.append('originalName', rawFile.name || file.name || 'receipt.jpg');
      form.append('billId', billMeta.id);
      form.append('firm', billMeta.firm || 'General');
      form.append('date', billMeta.date);
      form.append('dueDate', billMeta.dueDate || '');
      form.append('enteredDate', billMeta.enteredDate || '');
      form.append('vendor', billMeta.vendor);
      form.append('amount', String(billMeta.amount || 0));
      form.append('currency', billMeta.currency || 'INR');
      form.append('category', billMeta.category || 'other');
      form.append('notes', billMeta.notes || '');
      form.append('index', String(index));
      if (folderHint?.folderId) form.append('folderId', folderHint.folderId);
      if (folderHint?.firmId) form.append('firmId', folderHint.firmId);

      const res = await fetch('/api/upload', {
        method: 'POST',
        headers: this._headers(),
        body: form
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Failed to upload ${rawFile.name}`);
      return data.file;
    }

    // Large file (> 3.8 MB, e.g. large PDF): server-initiated Google Drive resumable upload
    if (onProgress) onProgress(`Starting large-file upload for ${rawFile.name}...`);
    const initRes = await fetch('/api/upload', {
      method: 'POST',
      headers: this._headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        bill: billMeta,
        originalName: rawFile.name,
        mimeType: file.type || 'application/octet-stream',
        fileSize: file.size,
        index,
        folderId: folderHint?.folderId || '',
        firmId: folderHint?.firmId || ''
      })
    });
    const initData = await initRes.json();
    if (!initRes.ok || !initData.uploadUrl) {
      throw new Error(initData.error || 'Could not start large-file Drive upload.');
    }

    if (onProgress) onProgress(`Uploading ${rawFile.name} directly to Google Drive...`);
    const putRes = await fetch(initData.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
      body: file
    });
    if (!putRes.ok) {
      throw new Error(`Direct Google Drive upload failed (${putRes.status}).`);
    }
    const uploaded = await putRes.json();
    return {
      id: uploaded.id,
      driveFileId: uploaded.id,
      name: uploaded.name || initData.driveName,
      originalName: rawFile.name,
      mimeType: uploaded.mimeType || file.type || 'application/octet-stream',
      size: Number(uploaded.size) || file.size,
      webViewLink: uploaded.webViewLink || `https://drive.google.com/file/d/${uploaded.id}/view`,
      firmId: initData.firmId,
      folderId: initData.folderId,
      folderPath: initData.folderPath
    };
  }

  async saveBill(billInput, newFiles = [], removedFileIds = [], onProgress = null) {
    const id = billInput.id || generateId();
    const billMeta = { ...billInput, id };

    const keptFiles = (billInput.files || []).filter(
      f => !removedFileIds.includes(f.id) && !removedFileIds.includes(f.driveFileId)
    );

    let folderHint = this._findFolderHint(billMeta.firm, billMeta.date);
    const uploadedFiles = [];

    if (newFiles.length === 1) {
      if (onProgress) onProgress(`Uploading ${newFiles[0].name} to Google Drive...`);
      const uploaded = await this._uploadSingleFile(newFiles[0], billMeta, keptFiles.length, folderHint, onProgress);
      uploadedFiles.push(uploaded);
      if (uploaded.folderId) folderHint = { folderId: uploaded.folderId, firmId: uploaded.firmId || folderHint.firmId };
    } else if (newFiles.length > 1) {
      // If folder already exists, upload ALL files in parallel; otherwise upload file 0 first to create folder once, then rest in parallel
      if (folderHint.folderId) {
        if (onProgress) onProgress(`Uploading ${newFiles.length} files in parallel to Google Drive...`);
        const results = await Promise.all(
          newFiles.map((f, i) => this._uploadSingleFile(f, billMeta, keptFiles.length + i, folderHint, onProgress))
        );
        uploadedFiles.push(...results);
      } else {
        if (onProgress) onProgress(`Uploading ${newFiles[0].name} (1/${newFiles.length}) to Google Drive...`);
        const first = await this._uploadSingleFile(newFiles[0], billMeta, keptFiles.length, folderHint, onProgress);
        uploadedFiles.push(first);
        folderHint = { folderId: first.folderId, firmId: first.firmId || folderHint.firmId };

        if (onProgress) onProgress(`Uploading remaining ${newFiles.length - 1} file(s) in parallel...`);
        const rest = await Promise.all(
          newFiles.slice(1).map((f, i) => this._uploadSingleFile(f, billMeta, keptFiles.length + 1 + i, folderHint, onProgress))
        );
        uploadedFiles.push(...rest);
      }
    }

    const resolvedFolderId = uploadedFiles[0]?.folderId || folderHint.folderId || billMeta.folderId || null;
    const resolvedFirmId = uploadedFiles[0]?.firmId || folderHint.firmId || billMeta.firmId || null;
    const resolvedFolderPath = uploadedFiles[0]?.folderPath || folderHint.folderPath || billMeta.folderPath || undefined;

    if (onProgress) onProgress('Saving bill details & updating Google Drive index...');
    const res = await fetch('/api/bills', {
      method: 'POST',
      headers: this._headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        bill: {
          ...billMeta,
          folderId: resolvedFolderId,
          firmId: resolvedFirmId,
          folderPath: resolvedFolderPath,
          files: [...keptFiles, ...uploadedFiles]
        },
        removedFileIds
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to save bill.');

    this.bills = Array.isArray(data.bills) ? data.bills : this.bills;
    this._persistSnapshot();
    return data.bill;
  }

  async deleteBill(billId) {
    const res = await fetch(`/api/bills?id=${encodeURIComponent(billId)}`, {
      method: 'DELETE',
      headers: this._headers()
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to delete bill.');
    this.bills = Array.isArray(data.bills) ? data.bills : this.bills.filter(b => b.id !== billId);
    this._persistSnapshot();
  }

  async getFileBlob(fileMeta) {
    const fid = fileMeta.driveFileId || fileMeta.id;
    if (fid && this._fileBlobCache.has(fid)) {
      // Refresh LRU position
      const cached = this._fileBlobCache.get(fid);
      this._fileBlobCache.delete(fid);
      this._fileBlobCache.set(fid, cached);
      return cached;
    }

    const params = new URLSearchParams({
      id: fid,
      mime: fileMeta.mimeType || '',
      name: fileMeta.name || 'receipt'
    });
    const res = await fetch(`/api/file?${params.toString()}`, {
      headers: this._headers()
    });
    if (!res.ok) {
      let msg = 'Could not load receipt preview from Google Drive.';
      try {
        const j = await res.json();
        if (j.error) msg = j.error;
      } catch {}
      throw new Error(msg);
    }
    const blob = await res.blob();
    if (fid) {
      if (this._fileBlobCache.size >= MAX_BLOB_CACHE_ITEMS) {
        const oldestKey = this._fileBlobCache.keys().next().value;
        this._fileBlobCache.delete(oldestKey);
      }
      this._fileBlobCache.set(fid, blob);
    }
    return blob;
  }

  async rebuildDriveIndex() {
    const res = await fetch('/api/rebuild', {
      method: 'POST',
      headers: this._headers()
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to rebuild Drive index.');
    this.bills = Array.isArray(data.bills) ? data.bills : [];
    this._persistSnapshot();
    return this.bills.length;
  }

  async saveGlobalAiConfig({ apiKey = '', precisionMode = 'high' }) {
    const res = await fetch('/api/ai-config', {
      method: 'POST',
      headers: this._headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ apiKey, precisionMode })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to verify Gemini API key.');
    this.aiVisionConfigured = true;
    this.aiModel = data.verifiedModel || 'gemini-3.8-flash';
    this.aiPrecisionMode = data.precisionMode || precisionMode;
    this._persistSnapshot();
    return data;
  }

  /**
   * Uses fast PATCH /api/bills (zero folder lookups!) for instant Mark Paid / Unpaid updates.
   */
  async toggleBillPaid(billId, paid = true) {
    const res = await fetch('/api/bills', {
      method: 'PATCH',
      headers: this._headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ id: billId, paid: Boolean(paid) })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to update payment status.');
    if (Array.isArray(data.bills)) {
      this.bills = data.bills;
      this._persistSnapshot();
    }
    return data.bill;
  }

  async getPushServerStatus() {
    const res = await fetch('/api/push-config', { headers: this._headers() });
    if (!res.ok) return { configured: false, subscriberCount: 0 };
    return await res.json();
  }

  async subscribeDeviceToPush(deviceLabel = '') {
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      throw new Error('Push notifications are not supported in this browser. On iPhone/iPad, use Add to Home Screen first.');
    }

    const perm = await Notification.requestPermission();
    if (perm !== 'granted') {
      throw new Error('Notification permission was blocked. Please allow notifications in browser site settings.');
    }

    const status = await this.getPushServerStatus();
    if (!status.publicKey) {
      throw new Error('Could not load push notification server key.');
    }

    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const appServerKey = urlBase64ToUint8Array(status.publicKey);
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: appServerKey
      });
    }

    const res = await fetch('/api/push-config', {
      method: 'POST',
      headers: this._headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        action: 'subscribe',
        subscription: sub.toJSON(),
        deviceLabel: deviceLabel || navigator.userAgent.slice(0, 64)
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to register push notifications.');
    return { subscription: sub, subscriberCount: data.subscriberCount || 1 };
  }

  async sendTestPush() {
    let subJson = null;
    if ('serviceWorker' in navigator && 'PushManager' in window) {
      try {
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.getSubscription();
        if (sub) subJson = sub.toJSON();
      } catch {}
    }
    const res = await fetch('/api/push-config', {
      method: 'POST',
      headers: this._headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        action: 'test',
        subscription: subJson
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Test notification failed.');
    return data;
  }
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}
