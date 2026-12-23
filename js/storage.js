// Global Google Drive API Client (talks to Vercel /api/* endpoints — zero per-device Google login)
import { generateId, loadSavedPin, savePin } from './config.js';

const MAX_DIRECT_UPLOAD_BYTES = 3.8 * 1024 * 1024; // stay safely under Vercel 4.5 MB body limit

/**
 * Optimizes large camera photos (> 3.2 MB) so mobile uploads stay fast and crisp
 */
async function optimizeImageIfNeeded(file) {
  if (!file || !(file.type || '').startsWith('image/') || file.type === 'image/svg+xml') {
    return file;
  }
  if (file.size <= 3.2 * 1024 * 1024) return file;

  return new Promise((resolve) => {
    const img = new Image();
    const objUrl = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(objUrl);
      const maxDim = 2200;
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
          const newName = (file.name || 'receipt.jpg').replace(/\.[^.]+$/, '') + '.jpg';
          resolve(new File([blob], newName, { type: 'image/jpeg' }));
        },
        'image/jpeg',
        0.86
      );
    };
    img.onerror = () => {
      URL.revokeObjectURL(objUrl);
      resolve(file);
    };
    img.src = objUrl;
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
    await this.loadBills();
    return this.pinUnlocked;
  }

  async loadBills() {
    this.lastError = null;
    const statusRes = await fetch('/api/status', { headers: this._headers() });
    if (!statusRes.ok) {
      throw new Error('Could not reach BillVault server API.');
    }
    const status = await statusRes.json();
    this.configured = Boolean(status.configured);
    this.hasClientCreds = Boolean(status.hasClientCreds);
    this.missingEnv = Array.isArray(status.missing) ? status.missing : [];
    this.rootFolderName = status.rootFolderName || 'Bills';
    this.pinRequired = Boolean(status.pinRequired);
    this.pinUnlocked = !status.pinRequired || Boolean(status.pinValid);
    this.aiVisionConfigured = Boolean(status.aiVisionConfigured);
    this.aiModel = status.aiModel || null;
    this.aiPrecisionMode = status.aiPrecisionMode || 'high';

    if (!this.configured || !this.pinUnlocked) {
      this.bills = [];
      return this.bills;
    }

    const res = await fetch('/api/bills', { headers: this._headers() });
    const data = await res.json();
    if (res.status === 401 && data.code === 'PIN_REQUIRED') {
      this.pinRequired = true;
      this.pinUnlocked = false;
      this.bills = [];
      return this.bills;
    }
    if (!res.ok) {
      this.lastError = data.error || 'Failed to load bills from global Google Drive.';
      throw new Error(this.lastError);
    }

    this.rootFolderName = data.rootFolderName || this.rootFolderName;
    this.rootFolderId = data.rootFolderId || null;
    this.account = data.account || null;
    this.bills = Array.isArray(data.bills) ? data.bills : [];
    return this.bills;
  }

  async _uploadSingleFile(rawFile, billMeta, index, onProgress) {
    const file = await optimizeImageIfNeeded(rawFile);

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

      const res = await fetch('/api/upload', {
        method: 'POST',
        headers: this._headers(),
        body: form
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Failed to upload ${rawFile.name}`);
      return data.file;
    }

    // Large file (> 3.8 MB, e.g. large PDF): use server-initiated Google Drive resumable upload
    if (onProgress) onProgress(`Starting large-file upload for ${rawFile.name}...`);
    const initRes = await fetch('/api/upload', {
      method: 'POST',
      headers: this._headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        bill: billMeta,
        originalName: rawFile.name,
        mimeType: file.type || 'application/octet-stream',
        fileSize: file.size,
        index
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

    const uploadedFiles = [];
    for (let i = 0; i < newFiles.length; i++) {
      const f = newFiles[i];
      if (onProgress) onProgress(`Uploading ${f.name} (${i + 1}/${newFiles.length}) to Google Drive...`);
      const uploaded = await this._uploadSingleFile(f, billMeta, keptFiles.length + i, onProgress);
      uploadedFiles.push(uploaded);
    }

    if (onProgress) onProgress('Saving bill details & updating Google Drive index...');
    const res = await fetch('/api/bills', {
      method: 'POST',
      headers: this._headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        bill: {
          ...billMeta,
          files: [...keptFiles, ...uploadedFiles]
        },
        removedFileIds
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to save bill.');

    this.bills = Array.isArray(data.bills) ? data.bills : this.bills;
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
  }

  async getFileBlob(fileMeta) {
    const params = new URLSearchParams({
      id: fileMeta.driveFileId || fileMeta.id,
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
    return await res.blob();
  }

  async rebuildDriveIndex() {
    const res = await fetch('/api/rebuild', {
      method: 'POST',
      headers: this._headers()
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to rebuild Drive index.');
    this.bills = Array.isArray(data.bills) ? data.bills : [];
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
    return data;
  }

  async toggleBillPaid(billId, paid = true) {
    const existing = this.bills.find(b => b.id === billId);
    if (!existing) throw new Error('Bill not found.');
    return await this.saveBill({ ...existing, paid: Boolean(paid) }, [], []);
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
