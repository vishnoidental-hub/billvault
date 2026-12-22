// IndexedDB Local Vault for instant demo / offline bill storage
import { getDateFolderSegments, buildDriveFileName, generateId, formatMoney } from './config.js';

const DB_NAME = 'billvault_local_db_v1';
const DB_VERSION = 1;
const STORE_BILLS = 'bills';
const STORE_FILES = 'files';
const SEEDED_FLAG = 'billvault_demo_seeded_v1';

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE_BILLS)) {
        const store = db.createObjectStore(STORE_BILLS, { keyPath: 'id' });
        store.createIndex('date', 'date', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_FILES)) {
        const fStore = db.createObjectStore(STORE_FILES, { keyPath: 'id' });
        fStore.createIndex('billId', 'billId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txPromise(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
  });
}

function reqPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * Generates a realistic SVG receipt Blob for sample demo bills so preview works out of the box
 */
function makeSampleReceiptBlob(bill) {
  const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const subtotal = (bill.amount / 1.05).toFixed(2);
  const tax = (bill.amount - Number(subtotal)).toFixed(2);
  const rawDesc = bill.notes || (bill.vendor + ' Purchase');
  const shortDesc = rawDesc.length > 30 ? rawDesc.slice(0, 29) + '…' : rawDesc;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="520" height="680" viewBox="0 0 520 680">
    <rect width="520" height="680" fill="#f1f5f9"/>
    <path d="M50 36h420v590l-21-14-21 14-21-14-21 14-21-14-21 14-21-14-21 14-21-14-21 14-21-14-21 14-21-14-21 14-21-14-21 14-21-14-21 14-21-14-21 14V36z" fill="#ffffff" stroke="#e2e8f0" stroke-width="2"/>
    <rect x="50" y="36" width="420" height="10" fill="#0f766e"/>
    <text x="260" y="96" font-family="Segoe UI, Arial, sans-serif" font-size="24" font-weight="700" fill="#0f172a" text-anchor="middle">${esc(bill.vendor)}</text>
    <text x="260" y="124" font-family="Segoe UI, Arial, sans-serif" font-size="13" fill="#64748b" text-anchor="middle">OFFICIAL TAX INVOICE / RECEIPT</text>
    <line x1="82" y1="150" x2="438" y2="150" stroke="#cbd5e1" stroke-dasharray="6 6" stroke-width="2"/>
    <text x="86" y="186" font-family="monospace" font-size="14" fill="#475569">DATE:</text>
    <text x="434" y="186" font-family="monospace" font-size="14" font-weight="700" fill="#0f172a" text-anchor="end">${esc(bill.date)}</text>
    <text x="86" y="214" font-family="monospace" font-size="14" fill="#475569">CATEGORY:</text>
    <text x="434" y="214" font-family="monospace" font-size="14" fill="#0f172a" text-anchor="end">${esc(bill.category.toUpperCase())}</text>
    <text x="86" y="242" font-family="monospace" font-size="14" fill="#475569">RECEIPT NO:</text>
    <text x="434" y="242" font-family="monospace" font-size="14" fill="#0f172a" text-anchor="end">#BV-${esc(bill.date.replace(/-/g, ''))}</text>
    <line x1="82" y1="270" x2="438" y2="270" stroke="#cbd5e1" stroke-dasharray="6 6" stroke-width="2"/>
    <text x="86" y="310" font-family="Segoe UI, Arial, sans-serif" font-size="15" font-weight="600" fill="#0f172a">Description</text>
    <text x="434" y="310" font-family="Segoe UI, Arial, sans-serif" font-size="15" font-weight="600" fill="#0f172a" text-anchor="end">Amount</text>
    <text x="86" y="348" font-family="Segoe UI, Arial, sans-serif" font-size="14" fill="#334155">${esc(shortDesc)}</text>
    <text x="434" y="348" font-family="monospace" font-size="14" fill="#0f172a" text-anchor="end">${esc(formatMoney(subtotal, bill.currency))}</text>
    <text x="86" y="382" font-family="Segoe UI, Arial, sans-serif" font-size="14" fill="#64748b">GST / Taxes (5%)</text>
    <text x="434" y="382" font-family="monospace" font-size="14" fill="#64748b" text-anchor="end">${esc(formatMoney(tax, bill.currency))}</text>
    <line x1="82" y1="416" x2="438" y2="416" stroke="#0f172a" stroke-width="2"/>
    <text x="86" y="458" font-family="Segoe UI, Arial, sans-serif" font-size="19" font-weight="700" fill="#0f172a">TOTAL PAID</text>
    <text x="434" y="458" font-family="monospace" font-size="22" font-weight="700" fill="#0f766e" text-anchor="end">${esc(formatMoney(bill.amount, bill.currency))}</text>
    <rect x="86" y="502" width="348" height="48" rx="8" fill="#f0fdfa" stroke="#99f6e4"/>
    <text x="260" y="531" font-family="monospace" font-size="12" fill="#0f766e" text-anchor="middle">DRIVE PATH: ${esc(bill.folderPath)}</text>
    <text x="260" y="586" font-family="Segoe UI, Arial, sans-serif" font-size="12" fill="#94a3b8" text-anchor="middle">Sample receipt stored locally in BillVault Demo Mode</text>
  </svg>`;
  return new Blob([svg], { type: 'image/svg+xml' });
}

export class LocalBillStore {
  async listBills(rootFolderName = 'Bills') {
    const db = await openDB();
    const tx = db.transaction(STORE_BILLS, 'readonly');
    const bills = await reqPromise(tx.objectStore(STORE_BILLS).getAll());
    db.close();
    // Normalize folderPath to match current rootFolderName
    return bills
      .map(b => ({
        ...b,
        folderPath: getDateFolderSegments(b.date, rootFolderName).pathString
      }))
      .sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || ''));
  }

  async saveBill(billInput, newFiles = [], rootFolderName = 'Bills') {
    const db = await openDB();
    const id = billInput.id || generateId();
    const now = new Date().toISOString();
    const seg = getDateFolderSegments(billInput.date, rootFolderName);

    const existingFiles = Array.isArray(billInput.files) ? [...billInput.files] : [];
    const uploadedMeta = [];
    const fileRecords = [];

    for (let i = 0; i < newFiles.length; i++) {
      const f = newFiles[i];
      const fileId = generateId();
      const driveName = buildDriveFileName(billInput, f.name || 'receipt.png', existingFiles.length + i);
      uploadedMeta.push({
        id: fileId,
        localFileId: fileId,
        name: driveName,
        originalName: f.name || driveName,
        mimeType: f.type || 'application/octet-stream',
        size: f.size || 0,
        folderPath: seg.pathString
      });
      fileRecords.push({
        id: fileId,
        billId: id,
        name: driveName,
        originalName: f.name || driveName,
        mimeType: f.type || 'application/octet-stream',
        size: f.size || 0,
        blob: f
      });
    }

    const billRecord = {
      id,
      date: billInput.date,
      vendor: (billInput.vendor || '').trim(),
      amount: Number(billInput.amount) || 0,
      currency: billInput.currency || 'INR',
      category: billInput.category || 'other',
      notes: (billInput.notes || '').trim(),
      folderPath: seg.pathString,
      files: [...existingFiles, ...uploadedMeta],
      isSample: Boolean(billInput.isSample),
      createdAt: billInput.createdAt || now,
      updatedAt: now
    };

    const tx = db.transaction([STORE_BILLS, STORE_FILES], 'readwrite');
    tx.objectStore(STORE_BILLS).put(billRecord);
    const fileStore = tx.objectStore(STORE_FILES);
    for (const rec of fileRecords) {
      fileStore.put(rec);
    }
    await txPromise(tx);
    db.close();
    return billRecord;
  }

  async deleteFile(fileId) {
    const db = await openDB();
    const tx = db.transaction(STORE_FILES, 'readwrite');
    tx.objectStore(STORE_FILES).delete(fileId);
    await txPromise(tx);
    db.close();
  }

  async deleteBill(billId) {
    const db = await openDB();
    const tx = db.transaction([STORE_BILLS, STORE_FILES], 'readwrite');
    const bill = await reqPromise(tx.objectStore(STORE_BILLS).get(billId));
    tx.objectStore(STORE_BILLS).delete(billId);
    if (bill?.files) {
      const fStore = tx.objectStore(STORE_FILES);
      for (const f of bill.files) {
        if (f.localFileId || f.id) {
          fStore.delete(f.localFileId || f.id);
        }
      }
    }
    await txPromise(tx);
    db.close();
  }

  async getFileBlob(fileId) {
    const db = await openDB();
    const tx = db.transaction(STORE_FILES, 'readonly');
    const rec = await reqPromise(tx.objectStore(STORE_FILES).get(fileId));
    db.close();
    return rec ? rec.blob : null;
  }

  async clearAll() {
    const db = await openDB();
    const tx = db.transaction([STORE_BILLS, STORE_FILES], 'readwrite');
    tx.objectStore(STORE_BILLS).clear();
    tx.objectStore(STORE_FILES).clear();
    await txPromise(tx);
    db.close();
  }

  async seedDemoBillsIfFirstRun(currency = 'INR', rootFolderName = 'Bills') {
    if (localStorage.getItem(SEEDED_FLAG)) return false;
    const existing = await this.listBills(rootFolderName);
    if (existing.length > 0) {
      localStorage.setItem(SEEDED_FLAG, '1');
      return false;
    }

    const today = new Date();
    const fmtDate = (daysAgo) => {
      const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - daysAgo);
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${y}-${m}-${day}`;
    };

    const samples = [
      {
        date: fmtDate(0),
        vendor: 'FreshMart Superstore',
        amount: 2450.50,
        currency,
        category: 'groceries',
        notes: 'Weekly vegetables, dairy & household staples',
        isSample: true
      },
      {
        date: fmtDate(0),
        vendor: 'City Power Electric',
        amount: 3180.00,
        currency,
        category: 'utilities',
        notes: 'Monthly electricity bill — Auto-receipt',
        isSample: true
      },
      {
        date: fmtDate(4),
        vendor: 'Aroma Roasters Cafe',
        amount: 685.00,
        currency,
        category: 'dining',
        notes: 'Client lunch & coffee',
        isSample: true
      },
      {
        date: fmtDate(12),
        vendor: 'Apollo Pharmacy',
        amount: 1240.00,
        currency,
        category: 'medical',
        notes: 'Prescription & vitamins',
        isSample: true
      },
      {
        date: fmtDate(34),
        vendor: 'FiberNet Broadband',
        amount: 1178.82,
        currency,
        category: 'subscriptions',
        notes: '300 Mbps Home Fiber monthly invoice',
        isSample: true
      },
      {
        date: fmtDate(65),
        vendor: 'Metro Fuel Station',
        amount: 2800.00,
        currency,
        category: 'travel',
        notes: 'Full tank petrol refill',
        isSample: true
      }
    ];

    for (const s of samples) {
      const seg = getDateFolderSegments(s.date, rootFolderName);
      const blob = makeSampleReceiptBlob({ ...s, folderPath: seg.pathString });
      const file = new File([blob], `${s.vendor.toLowerCase().replace(/\s+/g, '-')}-receipt.svg`, { type: 'image/svg+xml' });
      await this.saveBill(s, [file], rootFolderName);
    }

    localStorage.setItem(SEEDED_FLAG, '1');
    return true;
  }
}
