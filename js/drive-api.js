// Google Identity Services (OAuth 2.0) + Google Drive REST API v3 Client
import { getDateFolderSegments, buildDriveFileName } from './config.js';

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
const SCOPES = 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile';
const INDEX_FILENAME = 'bills-index.json';
const SESSION_TOKEN_KEY = 'billvault_gis_token_v1';

function escapeQuery(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export class GoogleDriveClient {
  constructor() {
    this.accessToken = null;
    this.tokenExpiresAt = 0;
    this.userProfile = null;
    this.tokenClient = null;
    this.clientId = null;
    this.folderCache = new Map(); // key: `${parentId}::${name}` -> folderId
    this.indexFileId = null;
    this.rootFolderId = null;
    this._restoreSession();
  }

  _restoreSession() {
    try {
      const raw = sessionStorage.getItem(SESSION_TOKEN_KEY);
      if (!raw) return;
      const data = JSON.parse(raw);
      if (data.accessToken && data.expiresAt && Date.now() < data.expiresAt - 60000) {
        this.accessToken = data.accessToken;
        this.tokenExpiresAt = data.expiresAt;
        this.userProfile = data.userProfile || null;
      } else {
        sessionStorage.removeItem(SESSION_TOKEN_KEY);
      }
    } catch {
      // ignore
    }
  }

  _persistSession() {
    if (!this.accessToken) {
      sessionStorage.removeItem(SESSION_TOKEN_KEY);
      return;
    }
    sessionStorage.setItem(SESSION_TOKEN_KEY, JSON.stringify({
      accessToken: this.accessToken,
      expiresAt: this.tokenExpiresAt,
      userProfile: this.userProfile
    }));
  }

  isSignedIn() {
    return Boolean(this.accessToken && Date.now() < this.tokenExpiresAt - 30000);
  }

  getUser() {
    return this.userProfile;
  }

  async waitForGIS(timeoutMs = 8000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (window.google?.accounts?.oauth2) return true;
      await new Promise(r => setTimeout(r, 150));
    }
    return false;
  }

  async signIn(clientId, prompt = 'consent') {
    if (!clientId || !clientId.trim()) {
      throw new Error('Please enter your Google OAuth Client ID in Settings first.');
    }
    const ready = await this.waitForGIS();
    if (!ready) {
      throw new Error('Google Sign-In library failed to load. Please check your internet connection and reload.');
    }

    const trimmedId = clientId.trim();
    this.clientId = trimmedId;

    return new Promise((resolve, reject) => {
      try {
        this.tokenClient = window.google.accounts.oauth2.initTokenClient({
          client_id: trimmedId,
          scope: SCOPES,
          callback: async (resp) => {
            if (resp.error) {
              reject(new Error(resp.error_description || resp.error || 'Google Sign-In failed.'));
              return;
            }
            this.accessToken = resp.access_token;
            const expiresInSec = Number(resp.expires_in) || 3500;
            this.tokenExpiresAt = Date.now() + expiresInSec * 1000;
            this.folderCache.clear();
            this.indexFileId = null;
            this.rootFolderId = null;

            try {
              this.userProfile = await this._fetchUserProfile();
            } catch {
              this.userProfile = { name: 'Google Account', email: '' };
            }
            this._persistSession();
            resolve(this.userProfile);
          },
          error_callback: (err) => {
            reject(new Error(err?.message || 'Sign-in popup was closed or blocked.'));
          }
        });

        this.tokenClient.requestAccessToken({ prompt });
      } catch (err) {
        reject(err);
      }
    });
  }

  signOut() {
    if (this.accessToken && window.google?.accounts?.oauth2) {
      try {
        window.google.accounts.oauth2.revoke(this.accessToken, () => {});
      } catch {
        // ignore
      }
    }
    this.accessToken = null;
    this.tokenExpiresAt = 0;
    this.userProfile = null;
    this.folderCache.clear();
    this.indexFileId = null;
    this.rootFolderId = null;
    this._persistSession();
  }

  async _fetchUserProfile() {
    const res = await this._authedFetch('https://www.googleapis.com/oauth2/v3/userinfo');
    if (!res.ok) throw new Error('Could not fetch profile');
    const data = await res.json();
    return {
      name: data.name || data.email || 'Google User',
      email: data.email || '',
      picture: data.picture || ''
    };
  }

  async _authedFetch(url, options = {}) {
    if (!this.isSignedIn()) {
      throw new Error('Google Drive session expired. Please reconnect Google Drive.');
    }
    const headers = new Headers(options.headers || {});
    headers.set('Authorization', `Bearer ${this.accessToken}`);
    const res = await fetch(url, { ...options, headers });
    if (res.status === 401) {
      this.accessToken = null;
      this.tokenExpiresAt = 0;
      this._persistSession();
      throw new Error('Google Drive authorization expired. Please sign in again.');
    }
    return res;
  }

  async ensureFolder(name, parentId = 'root') {
    const cacheKey = `${parentId}::${name}`;
    if (this.folderCache.has(cacheKey)) {
      return this.folderCache.get(cacheKey);
    }

    const q = `name='${escapeQuery(name)}' and mimeType='application/vnd.google-apps.folder' and '${escapeQuery(parentId)}' in parents and trashed=false`;
    const searchUrl = `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=5&spaces=drive`;
    const searchRes = await this._authedFetch(searchUrl);
    if (!searchRes.ok) {
      const txt = await searchRes.text();
      throw new Error(`Failed to query Drive folder "${name}": ${txt}`);
    }
    const searchData = await searchRes.json();
    if (searchData.files && searchData.files.length > 0) {
      const existingId = searchData.files[0].id;
      this.folderCache.set(cacheKey, existingId);
      return existingId;
    }

    const createRes = await this._authedFetch(`${DRIVE_API}/files?fields=id,name`, {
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
    this.folderCache.set(cacheKey, created.id);
    return created.id;
  }

  /**
   * Ensures Bills / YYYY / MM-Month / YYYY-MM-DD folder chain exists
   * Returns { rootId, yearId, monthId, dateId, pathString }
   */
  async ensureDateFolderHierarchy(dateStr, rootFolderName = 'Bills') {
    const seg = getDateFolderSegments(dateStr, rootFolderName);
    const rootId = await this.ensureFolder(seg.root, 'root');
    this.rootFolderId = rootId;
    const yearId = await this.ensureFolder(seg.year, rootId);
    const monthId = await this.ensureFolder(seg.month, yearId);
    const dateId = await this.ensureFolder(seg.date, monthId);
    return {
      rootId,
      yearId,
      monthId,
      dateId,
      pathString: seg.pathString
    };
  }

  async ensureRootFolder(rootFolderName = 'Bills') {
    const id = await this.ensureFolder((rootFolderName || 'Bills').trim() || 'Bills', 'root');
    this.rootFolderId = id;
    return id;
  }

  async loadBillsIndex(rootFolderName = 'Bills') {
    const rootId = await this.ensureRootFolder(rootFolderName);
    const q = `name='${INDEX_FILENAME}' and '${escapeQuery(rootId)}' in parents and trashed=false`;
    const searchUrl = `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id,name,modifiedTime)&pageSize=5`;
    const searchRes = await this._authedFetch(searchUrl);
    if (!searchRes.ok) throw new Error('Failed to load bills index from Google Drive.');
    const data = await searchRes.json();

    if (!data.files || data.files.length === 0) {
      this.indexFileId = null;
      return { bills: [], rootFolderId: rootId };
    }

    this.indexFileId = data.files[0].id;
    const dlRes = await this._authedFetch(`${DRIVE_API}/files/${this.indexFileId}?alt=media`);
    if (!dlRes.ok) throw new Error('Failed to read bills-index.json from Google Drive.');
    const parsed = await dlRes.json();
    return {
      bills: Array.isArray(parsed?.bills) ? parsed.bills : [],
      rootFolderId: rootId
    };
  }

  async saveBillsIndex(bills, rootFolderName = 'Bills') {
    const rootId = await this.ensureRootFolder(rootFolderName);
    const payload = JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      rootFolderName,
      bills
    }, null, 2);

    if (this.indexFileId) {
      const res = await this._authedFetch(
        `${DRIVE_UPLOAD_API}/files/${this.indexFileId}?uploadType=media&fields=id`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: payload
        }
      );
      if (res.ok) return this.indexFileId;
      // If file was deleted externally, fall through to recreate
      this.indexFileId = null;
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

    const res = await this._authedFetch(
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
    this.indexFileId = created.id;
    return created.id;
  }

  async uploadFileToDateFolder(fileOrBlob, originalName, bill, index, rootFolderName = 'Bills') {
    const hierarchy = await this.ensureDateFolderHierarchy(bill.date, rootFolderName);
    const driveName = buildDriveFileName(bill, originalName || fileOrBlob.name || 'receipt.jpg', index);
    const mimeType = fileOrBlob.type || 'application/octet-stream';

    const metadata = {
      name: driveName,
      parents: [hierarchy.dateId],
      description: `${bill.vendor} | ${bill.date} | ${bill.currency} ${bill.amount}${bill.notes ? ' — ' + bill.notes : ''}`,
      appProperties: {
        billVault: 'true',
        billId: String(bill.id),
        billDate: String(bill.date),
        billVendor: String(bill.vendor || '').slice(0, 100),
        billAmount: String(bill.amount || 0),
        billCurrency: String(bill.currency || 'INR'),
        billCategory: String(bill.category || 'other')
      }
    };

    const boundary = 'billvault_file_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
    const headerPart =
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`;
    const footerPart = `\r\n--${boundary}--`;

    const bodyBlob = new Blob([headerPart, fileOrBlob, footerPart], {
      type: `multipart/related; boundary=${boundary}`
    });

    const url = `${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id,name,mimeType,size,webViewLink,parents`;
    const res = await this._authedFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body: bodyBlob
    });

    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`Failed to upload "${originalName}" to Google Drive: ${txt}`);
    }

    const uploaded = await res.json();
    return {
      id: uploaded.id,
      driveFileId: uploaded.id,
      name: uploaded.name,
      originalName: originalName || uploaded.name,
      mimeType: uploaded.mimeType || mimeType,
      size: Number(uploaded.size) || fileOrBlob.size || 0,
      webViewLink: uploaded.webViewLink || `https://drive.google.com/file/d/${uploaded.id}/view`,
      folderId: hierarchy.dateId,
      folderPath: hierarchy.pathString
    };
  }

  async moveFileToDateFolder(fileId, oldParentId, newDate, rootFolderName = 'Bills') {
    const hierarchy = await this.ensureDateFolderHierarchy(newDate, rootFolderName);
    if (oldParentId && oldParentId === hierarchy.dateId) {
      return { folderId: hierarchy.dateId, folderPath: hierarchy.pathString };
    }
    const params = new URLSearchParams({
      addParents: hierarchy.dateId,
      fields: 'id,parents'
    });
    if (oldParentId) {
      params.set('removeParents', oldParentId);
    }
    const res = await this._authedFetch(`${DRIVE_API}/files/${fileId}?${params.toString()}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`Failed to move file to new date folder: ${txt}`);
    }
    return { folderId: hierarchy.dateId, folderPath: hierarchy.pathString };
  }

  async trashFile(fileId) {
    const res = await this._authedFetch(`${DRIVE_API}/files/${fileId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trashed: true })
    });
    if (!res.ok && res.status !== 404) {
      const txt = await res.text();
      throw new Error(`Failed to remove Drive file: ${txt}`);
    }
  }

  async downloadFileBlob(fileId) {
    const res = await this._authedFetch(`${DRIVE_API}/files/${fileId}?alt=media`);
    if (!res.ok) throw new Error('Failed to load file preview from Google Drive.');
    return await res.blob();
  }

  /**
   * Rebuilds index by querying all Drive files tagged with appProperties.billVault='true'
   */
  async rebuildIndexFromDrive(rootFolderName = 'Bills') {
    const q = `appProperties has { key='billVault' and value='true' } and trashed=false`;
    const url = `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id,name,mimeType,size,webViewLink,parents,appProperties,createdTime)&pageSize=500`;
    const res = await this._authedFetch(url);
    if (!res.ok) throw new Error('Failed to scan Google Drive files.');
    const data = await res.json();
    const map = new Map();

    for (const f of (data.files || [])) {
      const p = f.appProperties || {};
      const billId = p.billId || f.id;
      const date = p.billDate || (f.createdTime || '').slice(0, 10);
      const seg = getDateFolderSegments(date, rootFolderName);
      if (!map.has(billId)) {
        map.set(billId, {
          id: billId,
          date,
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
    await this.saveBillsIndex(rebuilt, rootFolderName);
    return rebuilt;
  }
}
