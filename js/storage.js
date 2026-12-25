// Global Google Drive API Client with Role-Based Authentication (Admin & View-Only User)
// Optimized with:
// - Single-request bootstrap (1 API call returns session, role, status & bills)
// - Instant authenticated snapshot hydration (wiped cleanly on logout or 401)
// - Parallel multi-file uploads + Drive folderId reuse
// - Fast PATCH endpoint for Mark Paid / Unpaid (Admin only)
// - Client-side LRU Blob cache (wiped on logout)
import { generateId, normalizeFirmName } from './config.js';
import { resizeImageFile } from './bill-scanner.js';

const MAX_DIRECT_UPLOAD_BYTES = 3.8 * 1024 * 1024; // stay safely under Vercel 4.5 MB body limit
const SNAPSHOT_CACHE_KEY = 'billvault_snapshot_v3';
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
    this.users = [];
    this.userCount = 0;
    this.configured = false;
    this.hasClientCreds = false;
    this.missingEnv = [];
    this.authenticated = false;
    this.needsSetup = false;
    this.pinRequiredForSetup = false;
    this.currentUser = null;
    this.rootFolderName = 'Bills';
    this.rootFolderId = null;
    this.account = null;
    this.aiVisionConfigured = false;
    this.aiModel = null;
    this.aiPrecisionMode = 'high';
    this.lastError = null;
    this.onAuthExpired = null;
    this._fileBlobCache = new Map(); // driveFileId -> Blob (LRU)
    this._purgeLegacyLocalVault();
  }

  _purgeLegacyLocalVault() {
    try {
      localStorage.removeItem('billvault_demo_seeded_v1');
      localStorage.removeItem('billvault_snapshot_v2');
      localStorage.removeItem('billvault_pin_v1');
      sessionStorage.removeItem('billvault_gis_token_v1');
      if (typeof indexedDB !== 'undefined' && indexedDB.deleteDatabase) {
        indexedDB.deleteDatabase('billvault_local_db_v1');
      }
    } catch {
      // ignore
    }
  }

  /**
   * Synchronously hydrates last-known authenticated Drive snapshot from localStorage for instant boot.
   * Always validated against live /api/bills session check in background and wiped on logout / 401.
   */
  hydrateFromCache() {
    try {
      const raw = localStorage.getItem(SNAPSHOT_CACHE_KEY);
      if (!raw) return false;
      const snap = JSON.parse(raw);
      if (!snap || !snap.configured || !snap.authenticated || !snap.currentUser?.id) return false;

      this.configured = Boolean(snap.configured);
      this.hasClientCreds = Boolean(snap.hasClientCreds);
      this.missingEnv = Array.isArray(snap.missingEnv) ? snap.missingEnv : [];
      this.authenticated = true;
      this.needsSetup = false;
      this.currentUser = snap.currentUser;
      this.userCount = Number(snap.userCount) || 0;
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
      if (!this.configured || !this.authenticated || !this.currentUser?.id) return;
      const snap = {
        savedAt: Date.now(),
        configured: this.configured,
        hasClientCreds: this.hasClientCreds,
        missingEnv: this.missingEnv,
        authenticated: true,
        currentUser: this.currentUser,
        userCount: this.userCount,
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

  clearAuthState({ needsSetup = false, pinRequiredForSetup = false } = {}) {
    this.authenticated = false;
    this.needsSetup = Boolean(needsSetup);
    this.pinRequiredForSetup = Boolean(pinRequiredForSetup);
    this.currentUser = null;
    this.bills = [];
    this.users = [];
    this.userCount = 0;
    this.rootFolderId = null;
    this.account = null;
    this.aiVisionConfigured = false;
    this.aiModel = null;
    this._fileBlobCache.clear();
    this._clearSnapshot();
  }

  _handleUnauthorized(res, data) {
    if (res.status !== 401) return false;
    const wasAuthed = this.authenticated;
    this.clearAuthState({
      needsSetup: Boolean(data?.needsSetup || data?.code === 'SETUP_REQUIRED'),
      pinRequiredForSetup: Boolean(data?.pinRequiredForSetup)
    });
    if (wasAuthed && typeof this.onAuthExpired === 'function') {
      this.onAuthExpired(data);
    }
    return true;
  }

  updateSettings(settings) {
    this.settings = settings;
  }

  _headers(extra = {}) {
    return { ...extra };
  }

  isAuthenticated() {
    return Boolean(this.authenticated && this.currentUser);
  }

  isAdmin() {
    return Boolean(this.authenticated && this.currentUser?.role === 'admin');
  }

  isDriveConnected() {
    return this.configured && this.authenticated && !this.lastError;
  }

  getCurrentUser() {
    return this.currentUser;
  }

  getUser() {
    return this.account;
  }

  // ---------- Authentication & User Management ----------

  async setupAdmin({ displayName, username, password, setupPin = '' }) {
    const res = await fetch('/api/users', {
      method: 'POST',
      credentials: 'same-origin',
      headers: this._headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        action: 'setup',
        displayName,
        username,
        password,
        setupPin
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || 'Could not create Admin account.');
    }
    this.authenticated = true;
    this.needsSetup = false;
    this.currentUser = data.user;
    await this.loadBills({ forceRefresh: true });
    return this.currentUser;
  }

  async login({ username, password }) {
    const res = await fetch('/api/users', {
      method: 'POST',
      credentials: 'same-origin',
      headers: this._headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        action: 'login',
        username,
        password
      })
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && (data.code === 'SETUP_REQUIRED' || data.needsSetup)) {
      this.clearAuthState({ needsSetup: true, pinRequiredForSetup: Boolean(data.pinRequiredForSetup) });
      throw new Error(data.error || 'Admin setup required.');
    }
    if (!res.ok) {
      throw new Error(data.error || 'Invalid username or password.');
    }
    this.authenticated = true;
    this.needsSetup = false;
    this.currentUser = data.user;
    await this.loadBills({ forceRefresh: true });
    return this.currentUser;
  }

  async logout() {
    try {
      await fetch('/api/users', {
        method: 'POST',
        credentials: 'same-origin',
        headers: this._headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ action: 'logout' })
      });
    } catch {
      // Clear client state even if offline
    }
    this.clearAuthState({ needsSetup: false });
  }

  async changeMyPassword({ currentPassword, newPassword }) {
    const res = await fetch('/api/users', {
      method: 'POST',
      credentials: 'same-origin',
      headers: this._headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        action: 'change_password',
        currentPassword,
        newPassword
      })
    });
    const data = await res.json().catch(() => ({}));
    if (this._handleUnauthorized(res, data)) {
      throw new Error(data.error || 'Session expired. Please sign in again.');
    }
    if (!res.ok) {
      throw new Error(data.error || 'Could not update password.');
    }
    if (data.user) {
      this.currentUser = data.user;
      this._persistSnapshot();
    }
    return data.user;
  }

  async loadUsers({ forceRefresh = false } = {}) {
    const url = forceRefresh ? '/api/users?refresh=1' : '/api/users';
    const res = await fetch(url, {
      credentials: 'same-origin',
      headers: this._headers()
    });
    const data = await res.json().catch(() => ({}));
    if (this._handleUnauthorized(res, data)) {
      throw new Error(data.error || 'Session expired. Please sign in again.');
    }
    if (!res.ok) {
      throw new Error(data.error || 'Failed to load users.');
    }
    this.users = Array.isArray(data.users) ? data.users : [];
    this.userCount = this.users.length;
    this._persistSnapshot();
    return this.users;
  }

  async createUser({ displayName, username, password, role }) {
    const res = await fetch('/api/users', {
      method: 'POST',
      credentials: 'same-origin',
      headers: this._headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        action: 'create',
        displayName,
        username,
        password,
        role
      })
    });
    const data = await res.json().catch(() => ({}));
    if (this._handleUnauthorized(res, data)) {
      throw new Error(data.error || 'Session expired. Please sign in again.');
    }
    if (!res.ok) {
      throw new Error(data.error || 'Failed to create user.');
    }
    if (Array.isArray(data.users)) {
      this.users = data.users;
      this.userCount = this.users.length;
      this._persistSnapshot();
    }
    return data.user;
  }

  async updateUser({ id, displayName, role, active, password }) {
    const payload = { id };
    if (displayName !== undefined) payload.displayName = displayName;
    if (role !== undefined) payload.role = role;
    if (active !== undefined) payload.active = active;
    if (password !== undefined && password !== '') payload.password = password;

    const res = await fetch('/api/users', {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: this._headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (this._handleUnauthorized(res, data)) {
      throw new Error(data.error || 'Session expired. Please sign in again.');
    }
    if (!res.ok) {
      throw new Error(data.error || 'Failed to update user.');
    }
    if (Array.isArray(data.users)) {
      this.users = data.users;
      this.userCount = this.users.length;
    }
    if (data.user && this.currentUser && data.user.id === this.currentUser.id) {
      this.currentUser = data.user;
    }
    this._persistSnapshot();
    return data.user;
  }

  async deleteUser(userId) {
    const res = await fetch(`/api/users?id=${encodeURIComponent(userId)}`, {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: this._headers()
    });
    const data = await res.json().catch(() => ({}));
    if (this._handleUnauthorized(res, data)) {
      throw new Error(data.error || 'Session expired. Please sign in again.');
    }
    if (!res.ok) {
      throw new Error(data.error || 'Failed to delete user.');
    }
    if (Array.isArray(data.users)) {
      this.users = data.users;
      this.userCount = this.users.length;
      this._persistSnapshot();
    }
    return data.deletedId;
  }

  // ---------- Bills & Drive API ----------

  /**
   * Single-request bootstrap: fetches session, role, Drive status, AI Vision config & bills in 1 round-trip.
   */
  async loadBills({ forceRefresh = false } = {}) {
    this.lastError = null;
    const endpoint = forceRefresh ? '/api/bills?refresh=1' : '/api/bills';
    const res = await fetch(endpoint, {
      credentials: 'same-origin',
      headers: this._headers()
    });
    let data = {};
    try {
      data = await res.json();
    } catch {
      throw new Error('Could not reach BillVault server API.');
    }

    if (res.status === 401) {
      this.configured = Boolean(data.configured);
      this.hasClientCreds = Boolean(data.hasClientCreds);
      this.missingEnv = Array.isArray(data.missing) ? data.missing : [];
      this.rootFolderName = data.rootFolderName || this.rootFolderName;
      this.clearAuthState({
        needsSetup: Boolean(data.needsSetup || data.code === 'SETUP_REQUIRED'),
        pinRequiredForSetup: Boolean(data.pinRequiredForSetup)
      });
      return this.bills;
    }

    if (!res.ok) {
      this.lastError = data.error || 'Failed to load bills from global Google Drive.';
      throw new Error(this.lastError);
    }

    this.configured = Boolean(data.configured);
    this.hasClientCreds = Boolean(data.hasClientCreds);
    this.missingEnv = Array.isArray(data.missing) ? data.missing : [];
    this.needsSetup = Boolean(data.needsSetup);
    this.pinRequiredForSetup = Boolean(data.pinRequiredForSetup);
    this.authenticated = Boolean(data.authenticated && data.user);
    this.currentUser = data.user || null;
    this.userCount = Number(data.userCount) || this.userCount || 0;
    this.rootFolderName = data.rootFolderName || this.rootFolderName;
    this.rootFolderId = data.rootFolderId || null;
    this.account = data.account || null;
    this.aiVisionConfigured = Boolean(data.aiVisionConfigured);
    this.aiModel = data.aiModel || null;
    this.aiPrecisionMode = data.aiPrecisionMode || 'high';
    this.bills = Array.isArray(data.bills) ? data.bills : [];

    if (this.configured && this.authenticated) {
      this._persistSnapshot();
    } else {
      this._clearSnapshot();
    }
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
        credentials: 'same-origin',
        headers: this._headers(),
        body: form
      });
      const data = await res.json().catch(() => ({}));
      if (this._handleUnauthorized(res, data)) {
        throw new Error(data.error || 'Session expired. Please sign in again.');
      }
      if (!res.ok) throw new Error(data.error || `Failed to upload ${rawFile.name}`);
      return data.file;
    }

    // Large file (> 3.8 MB, e.g. large PDF): server-initiated Google Drive resumable upload
    if (onProgress) onProgress(`Starting large-file upload for ${rawFile.name}...`);
    const initRes = await fetch('/api/upload', {
      method: 'POST',
      credentials: 'same-origin',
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
    const initData = await initRes.json().catch(() => ({}));
    if (this._handleUnauthorized(initRes, initData)) {
      throw new Error(initData.error || 'Session expired. Please sign in again.');
    }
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
      credentials: 'same-origin',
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
    const data = await res.json().catch(() => ({}));
    if (this._handleUnauthorized(res, data)) {
      throw new Error(data.error || 'Session expired. Please sign in again.');
    }
    if (!res.ok) throw new Error(data.error || 'Failed to save bill.');

    this.bills = Array.isArray(data.bills) ? data.bills : this.bills;
    this._persistSnapshot();
    return data.bill;
  }

  async deleteBill(billId) {
    const res = await fetch(`/api/bills?id=${encodeURIComponent(billId)}`, {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: this._headers()
    });
    const data = await res.json().catch(() => ({}));
    if (this._handleUnauthorized(res, data)) {
      throw new Error(data.error || 'Session expired. Please sign in again.');
    }
    if (!res.ok) throw new Error(data.error || 'Failed to delete bill.');
    this.bills = Array.isArray(data.bills) ? data.bills : this.bills.filter(b => b.id !== billId);
    this._persistSnapshot();
  }

  async getFileBlob(fileMeta) {
    const fid = fileMeta.driveFileId || fileMeta.id;
    if (fid && this._fileBlobCache.has(fid)) {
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
      credentials: 'same-origin',
      headers: this._headers()
    });
    if (!res.ok) {
      let data = {};
      try {
        data = await res.json();
      } catch {}
      this._handleUnauthorized(res, data);
      throw new Error(data.error || 'Could not load receipt preview from Google Drive.');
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
      credentials: 'same-origin',
      headers: this._headers()
    });
    const data = await res.json().catch(() => ({}));
    if (this._handleUnauthorized(res, data)) {
      throw new Error(data.error || 'Session expired. Please sign in again.');
    }
    if (!res.ok) throw new Error(data.error || 'Failed to rebuild Drive index.');
    this.bills = Array.isArray(data.bills) ? data.bills : [];
    this._persistSnapshot();
    return this.bills.length;
  }

  async saveGlobalAiConfig({ apiKey = '', precisionMode = 'high' }) {
    const res = await fetch('/api/ai-config', {
      method: 'POST',
      credentials: 'same-origin',
      headers: this._headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ apiKey, precisionMode })
    });
    const data = await res.json().catch(() => ({}));
    if (this._handleUnauthorized(res, data)) {
      throw new Error(data.error || 'Session expired. Please sign in again.');
    }
    if (!res.ok) throw new Error(data.error || 'Failed to verify Gemini API key.');
    this.aiVisionConfigured = true;
    this.aiModel = data.verifiedModel || 'gemini-3.8-flash';
    this.aiPrecisionMode = data.precisionMode || precisionMode;
    this._persistSnapshot();
    return data;
  }

  /**
   * Uses fast PATCH /api/bills (Admin only) for instant Mark Paid / Unpaid updates.
   */
  async toggleBillPaid(billId, paid = true) {
    const res = await fetch('/api/bills', {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: this._headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ id: billId, paid: Boolean(paid) })
    });
    const data = await res.json().catch(() => ({}));
    if (this._handleUnauthorized(res, data)) {
      throw new Error(data.error || 'Session expired. Please sign in again.');
    }
    if (!res.ok) throw new Error(data.error || 'Failed to update payment status.');
    if (Array.isArray(data.bills)) {
      this.bills = data.bills;
      this._persistSnapshot();
    }
    return data.bill;
  }

  async getPushServerStatus() {
    const res = await fetch('/api/push-config', {
      credentials: 'same-origin',
      headers: this._headers()
    });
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
      credentials: 'same-origin',
      headers: this._headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        action: 'subscribe',
        subscription: sub.toJSON(),
        deviceLabel: deviceLabel || navigator.userAgent.slice(0, 64)
      })
    });
    const data = await res.json().catch(() => ({}));
    if (this._handleUnauthorized(res, data)) {
      throw new Error(data.error || 'Session expired. Please sign in again.');
    }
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
      credentials: 'same-origin',
      headers: this._headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        action: 'test',
        subscription: subJson
      })
    });
    const data = await res.json().catch(() => ({}));
    if (this._handleUnauthorized(res, data)) {
      throw new Error(data.error || 'Session expired. Please sign in again.');
    }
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
