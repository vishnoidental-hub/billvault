// Pure Google Drive v3 Storage Manager (No local vault / demo data)
import { GoogleDriveClient } from './drive-api.js';
import { getDateFolderSegments, generateId } from './config.js';

export class StorageManager {
  constructor(settings) {
    this.settings = settings;
    this.drive = new GoogleDriveClient();
    this.bills = [];
    this.rootFolderId = null;
    this._purgeLegacyLocalVault();
  }

  /**
   * Cleans up any legacy local demo IndexedDB/flags from earlier versions
   */
  _purgeLegacyLocalVault() {
    try {
      localStorage.removeItem('billvault_demo_seeded_v1');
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

  isDriveConnected() {
    return this.drive.isSignedIn();
  }

  getUser() {
    return this.drive.getUser();
  }

  async connectDrive(clientId) {
    const idToUse = (clientId || this.settings.googleClientId || '').trim();
    const profile = await this.drive.signIn(idToUse);
    this.settings.googleClientId = idToUse;
    await this.loadBills();
    return profile;
  }

  disconnectDrive() {
    this.drive.signOut();
    this.bills = [];
    this.rootFolderId = null;
  }

  async loadBills() {
    const rootName = this.settings.rootFolderName || 'Bills';
    if (!this.isDriveConnected()) {
      this.bills = [];
      this.rootFolderId = null;
      return this.bills;
    }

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

  async saveBill(billInput, newFiles = [], removedFileIds = [], onProgress = null) {
    if (!this.isDriveConnected()) {
      throw new Error('Please sign in with Google Drive first to save bills.');
    }

    const rootName = this.settings.rootFolderName || 'Bills';
    const id = billInput.id || generateId();
    const now = new Date().toISOString();
    const existingBill = this.bills.find(b => b.id === id);
    const seg = getDateFolderSegments(billInput.date, rootName);

    if (onProgress) onProgress(`Ensuring Drive folder ${seg.pathString}...`);
    const hierarchy = await this.drive.ensureDateFolderHierarchy(billInput.date, rootName);

    // Handle removed files
    let keptFiles = (billInput.files || []).filter(
      f => !removedFileIds.includes(f.id) && !removedFileIds.includes(f.driveFileId)
    );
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
    if (!this.isDriveConnected()) {
      throw new Error('Please sign in with Google Drive first.');
    }

    const rootName = this.settings.rootFolderName || 'Bills';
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
    if (!this.isDriveConnected() || !fileMeta.driveFileId) {
      throw new Error('Sign in with Google Drive to view this receipt.');
    }
    return await this.drive.downloadFileBlob(fileMeta.driveFileId);
  }

  async rebuildDriveIndex() {
    if (!this.isDriveConnected()) throw new Error('Connect Google Drive first.');
    this.bills = await this.drive.rebuildIndexFromDrive(this.settings.rootFolderName || 'Bills');
    return this.bills.length;
  }
}
