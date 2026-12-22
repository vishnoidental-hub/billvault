// Unified Storage Manager bridging Local IndexedDB Vault and Google Drive v3
import { GoogleDriveClient } from './drive-api.js';
import { LocalBillStore } from './local-store.js';
import { getDateFolderSegments, generateId } from './config.js';

export class StorageManager {
  constructor(settings) {
    this.settings = settings;
    this.drive = new GoogleDriveClient();
    this.local = new LocalBillStore();
    this.bills = [];
    this.rootFolderId = null;
  }

  updateSettings(settings) {
    this.settings = settings;
  }

  isDriveConnected() {
    return this.settings.mode === 'drive' && this.drive.isSignedIn();
  }

  getActiveMode() {
    return this.isDriveConnected() ? 'drive' : 'local';
  }

  getUser() {
    return this.drive.getUser();
  }

  async connectDrive(clientId) {
    const profile = await this.drive.signIn(clientId);
    this.settings.googleClientId = clientId.trim();
    this.settings.mode = 'drive';
    await this.loadBills();
    return profile;
  }

  disconnectDrive() {
    this.drive.signOut();
    this.settings.mode = 'local';
    this.rootFolderId = null;
  }

  async loadBills() {
    const rootName = this.settings.rootFolderName || 'Bills';
    if (this.isDriveConnected()) {
      const { bills, rootFolderId } = await this.drive.loadBillsIndex(rootName);
      this.rootFolderId = rootFolderId;
      this.bills = bills
        .map(b => ({
          ...b,
          folderPath: b.folderPath || getDateFolderSegments(b.date, rootName).pathString
        }))
        .sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || ''));
      return this.bills;
    }

    await this.local.seedDemoBillsIfFirstRun(this.settings.currency, rootName);
    this.bills = await this.local.listBills(rootName);
    return this.bills;
  }

  async saveBill(billInput, newFiles = [], removedFileIds = [], onProgress = null) {
    const rootName = this.settings.rootFolderName || 'Bills';

    if (!this.isDriveConnected()) {
      // Local mode
      if (removedFileIds.length > 0) {
        for (const fid of removedFileIds) {
          await this.local.deleteFile(fid);
        }
      }
      const cleanedInput = {
        ...billInput,
        files: (billInput.files || []).filter(f => !removedFileIds.includes(f.id) && !removedFileIds.includes(f.localFileId))
      };
      const saved = await this.local.saveBill(cleanedInput, newFiles, rootName);
      await this.loadBills();
      return saved;
    }

    // Google Drive mode
    const id = billInput.id || generateId();
    const now = new Date().toISOString();
    const existingBill = this.bills.find(b => b.id === id);
    const seg = getDateFolderSegments(billInput.date, rootName);

    if (onProgress) onProgress(`Ensuring Drive folder ${seg.pathString}...`);
    const hierarchy = await this.drive.ensureDateFolderHierarchy(billInput.date, rootName);

    // Handle removed files
    let keptFiles = (billInput.files || []).filter(f => !removedFileIds.includes(f.id) && !removedFileIds.includes(f.driveFileId));
    for (const fid of removedFileIds) {
      if (onProgress) onProgress('Removing deleted attachment from Drive...');
      await this.drive.trashFile(fid);
    }

    // If date changed on an existing bill, move existing Drive files into the new date folder
    if (existingBill && existingBill.date !== billInput.date && keptFiles.length > 0) {
      if (onProgress) onProgress(`Moving files to ${seg.pathString}...`);
      const movedFiles = [];
      for (const f of keptFiles) {
        if (f.driveFileId) {
          const moved = await this.drive.moveFileToDateFolder(f.driveFileId, f.folderId, billInput.date, rootName);
          movedFiles.push({ ...f, folderId: moved.folderId, folderPath: moved.folderPath });
        } else {
          movedFiles.push(f);
        }
      }
      keptFiles = movedFiles;
    }

    // Upload new files
    const uploadedFiles = [];
    for (let i = 0; i < newFiles.length; i++) {
      const f = newFiles[i];
      if (onProgress) onProgress(`Uploading ${f.name} (${i + 1}/${newFiles.length}) to ${seg.pathString}...`);
      const uploaded = await this.drive.uploadFileToDateFolder(
        f,
        f.name,
        { ...billInput, id },
        keptFiles.length + i,
        rootName
      );
      uploadedFiles.push(uploaded);
    }

    const billRecord = {
      id,
      date: billInput.date,
      vendor: (billInput.vendor || '').trim(),
      amount: Number(billInput.amount) || 0,
      currency: billInput.currency || this.settings.currency || 'INR',
      category: billInput.category || 'other',
      notes: (billInput.notes || '').trim(),
      folderId: hierarchy.dateId,
      folderPath: hierarchy.pathString,
      files: [...keptFiles, ...uploadedFiles],
      createdAt: existingBill?.createdAt || billInput.createdAt || now,
      updatedAt: now
    };

    const nextBills = existingBill
      ? this.bills.map(b => (b.id === id ? billRecord : b))
      : [billRecord, ...this.bills];

    if (onProgress) onProgress('Updating bills-index.json in Google Drive...');
    await this.drive.saveBillsIndex(nextBills, rootName);
    this.bills = nextBills.sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || ''));
    return billRecord;
  }

  async deleteBill(billId, onProgress = null) {
    const rootName = this.settings.rootFolderName || 'Bills';
    if (!this.isDriveConnected()) {
      await this.local.deleteBill(billId);
      await this.loadBills();
      return;
    }

    const bill = this.bills.find(b => b.id === billId);
    if (bill?.files) {
      for (const f of bill.files) {
        if (f.driveFileId) {
          if (onProgress) onProgress(`Moving ${f.name} to Drive Trash...`);
          await this.drive.trashFile(f.driveFileId);
        }
      }
    }
    const nextBills = this.bills.filter(b => b.id !== billId);
    if (onProgress) onProgress('Updating Google Drive index...');
    await this.drive.saveBillsIndex(nextBills, rootName);
    this.bills = nextBills;
  }

  async getFileBlob(fileMeta) {
    if (this.isDriveConnected() && fileMeta.driveFileId) {
      return await this.drive.downloadFileBlob(fileMeta.driveFileId);
    }
    return await this.local.getFileBlob(fileMeta.localFileId || fileMeta.id);
  }

  async getLocalBillCount() {
    const list = await this.local.listBills(this.settings.rootFolderName);
    return list.length;
  }

  /**
   * Syncs all bills stored in Local Vault into Google Drive date folders
   */
  async syncLocalBillsToDrive(onProgress = null) {
    if (!this.isDriveConnected()) {
      throw new Error('Connect Google Drive first to sync local bills.');
    }
    const rootName = this.settings.rootFolderName || 'Bills';
    const localBills = await this.local.listBills(rootName);
    if (localBills.length === 0) return 0;

    let synced = 0;
    for (let i = 0; i < localBills.length; i++) {
      const lb = localBills[i];
      // Skip if already present by ID
      if (this.bills.some(b => b.id === lb.id)) continue;

      if (onProgress) onProgress(`Syncing "${lb.vendor}" (${i + 1}/${localBills.length})...`);
      const fileObjs = [];
      for (const f of (lb.files || [])) {
        const blob = await this.local.getFileBlob(f.localFileId || f.id);
        if (blob) {
          fileObjs.push(new File([blob], f.originalName || f.name, { type: f.mimeType || blob.type }));
        }
      }
      await this.saveBill({
        ...lb,
        files: []
      }, fileObjs, [], onProgress);
      synced++;
    }
    return synced;
  }

  async rebuildDriveIndex() {
    if (!this.isDriveConnected()) throw new Error('Connect Google Drive first.');
    this.bills = await this.drive.rebuildIndexFromDrive(this.settings.rootFolderName || 'Bills');
    return this.bills.length;
  }

  async clearLocalBills() {
    await this.local.clearAll();
    if (!this.isDriveConnected()) {
      this.bills = [];
    }
  }
}
