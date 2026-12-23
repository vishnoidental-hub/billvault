// GET, POST, DELETE /api/bills — Global Google Drive Bills CRUD
import {
  getEnvConfig,
  verifyPin,
  getAccessToken,
  fetchDriveAccountInfo,
  loadBillsIndex,
  saveBillsIndex,
  ensureDateFolderHierarchy,
  moveFileToDateFolder,
  trashFile,
  normalizeFirmName
} from './_drive.js';

export async function GET(request) {
  try {
    const pin = verifyPin(request);
    if (!pin.ok) return pin.response;

    const cfg = getEnvConfig();
    if (!cfg.isConfigured) {
      return Response.json(
        {
          configured: false,
          hasClientCreds: cfg.hasClientCreds,
          missing: cfg.missing,
          rootFolderName: cfg.rootFolderName,
          bills: []
        },
        { status: 503 }
      );
    }

    const token = await getAccessToken();
    const [{ bills, rootFolderId }, account] = await Promise.all([
      loadBillsIndex(token, cfg.rootFolderName),
      fetchDriveAccountInfo(token)
    ]);

    return Response.json({
      configured: true,
      rootFolderName: cfg.rootFolderName,
      rootFolderId,
      account,
      bills
    });
  } catch (err) {
    console.error('GET /api/bills error:', err);
    return Response.json({ error: err.message || 'Failed to load bills from Google Drive' }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const pin = verifyPin(request);
    if (!pin.ok) return pin.response;

    const cfg = getEnvConfig();
    if (!cfg.isConfigured) {
      return Response.json({ error: 'Global Google Drive is not configured.' }, { status: 503 });
    }

    const body = await request.json();
    const billInput = body?.bill;
    const removedFileIds = Array.isArray(body?.removedFileIds) ? body.removedFileIds : [];

    if (!billInput?.date || !billInput?.vendor) {
      return Response.json({ error: 'Bill date and vendor are required.' }, { status: 400 });
    }

    const token = await getAccessToken();
    const { bills, indexFileId } = await loadBillsIndex(token, cfg.rootFolderName);
    const knownFirms = Array.from(new Set(bills.map(b => b.firm).filter(Boolean)));

    const id = billInput.id || crypto.randomUUID();
    const now = new Date().toISOString();
    const existingBill = bills.find(b => b.id === id);
    const safeFirm = normalizeFirmName(billInput.firm, knownFirms);
    const hierarchy = await ensureDateFolderHierarchy(token, billInput.date, cfg.rootFolderName, safeFirm);

    // Trash removed attachments
    for (const fid of removedFileIds) {
      if (fid) await trashFile(token, fid);
    }

    let finalFiles = (Array.isArray(billInput.files) ? billInput.files : []).filter(
      f => !removedFileIds.includes(f.id) && !removedFileIds.includes(f.driveFileId)
    );

    // If bill date OR billed firm changed, move existing attachments to the new Bills/<Firm>/YYYY/MM/Date folder in Google Drive
    const firmChanged = existingBill && normalizeFirmName(existingBill.firm) !== safeFirm;
    const dateChanged = existingBill && existingBill.date !== billInput.date;
    if ((dateChanged || firmChanged) && finalFiles.length > 0) {
      const movedFiles = [];
      for (const f of finalFiles) {
        if (f.driveFileId && f.folderId !== hierarchy.dateId) {
          const moved = await moveFileToDateFolder(token, f.driveFileId, f.folderId, billInput.date, cfg.rootFolderName, safeFirm);
          movedFiles.push({ ...f, folderId: moved.folderId, folderPath: moved.folderPath });
        } else {
          movedFiles.push({ ...f, folderPath: hierarchy.pathString });
        }
      }
      finalFiles = movedFiles;
    }

    const todayISO = now.slice(0, 10);
    const enteredDate = /^\d{4}-\d{2}-\d{2}$/.test(billInput.enteredDate || '')
      ? billInput.enteredDate
      : (existingBill?.enteredDate || (existingBill?.createdAt ? String(existingBill.createdAt).slice(0, 10) : todayISO));

    const dueDate = /^\d{4}-\d{2}-\d{2}$/.test(billInput.dueDate || '')
      ? billInput.dueDate
      : '';
    const isPaid = billInput.paid !== undefined ? Boolean(billInput.paid) : Boolean(existingBill?.paid);
    const paidAt = isPaid ? (existingBill?.paidAt || billInput.paidAt || now) : null;

    const billRecord = {
      id,
      firm: safeFirm,
      firmId: hierarchy.firmId,
      date: billInput.date,
      dueDate,
      paid: isPaid,
      paidAt,
      enteredDate,
      vendor: String(billInput.vendor).trim(),
      amount: Number(billInput.amount) || 0,
      currency: billInput.currency || 'INR',
      category: billInput.category || 'other',
      notes: String(billInput.notes || '').trim(),
      folderId: hierarchy.dateId,
      folderPath: hierarchy.pathString,
      files: finalFiles,
      createdAt: existingBill?.createdAt || billInput.createdAt || now,
      updatedAt: now
    };

    const nextBills = existingBill
      ? bills.map(b => (b.id === id ? billRecord : b))
      : [billRecord, ...bills];

    nextBills.sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || ''));

    await saveBillsIndex(token, nextBills, cfg.rootFolderName, indexFileId);

    return Response.json({
      bill: billRecord,
      bills: nextBills
    });
  } catch (err) {
    console.error('POST /api/bills error:', err);
    return Response.json({ error: err.message || 'Failed to save bill' }, { status: 500 });
  }
}

export async function DELETE(request) {
  try {
    const pin = verifyPin(request);
    if (!pin.ok) return pin.response;

    const cfg = getEnvConfig();
    if (!cfg.isConfigured) {
      return Response.json({ error: 'Global Google Drive is not configured.' }, { status: 503 });
    }

    const url = new URL(request.url);
    const billId = url.searchParams.get('id');
    if (!billId) {
      return Response.json({ error: 'Missing bill id.' }, { status: 400 });
    }

    const token = await getAccessToken();
    const { bills, indexFileId } = await loadBillsIndex(token, cfg.rootFolderName);
    const target = bills.find(b => b.id === billId);

    if (target?.files) {
      for (const f of target.files) {
        if (f.driveFileId) {
          await trashFile(token, f.driveFileId);
        }
      }
    }

    const nextBills = bills.filter(b => b.id !== billId);
    await saveBillsIndex(token, nextBills, cfg.rootFolderName, indexFileId);

    return Response.json({ deletedId: billId, bills: nextBills });
  } catch (err) {
    console.error('DELETE /api/bills error:', err);
    return Response.json({ error: err.message || 'Failed to delete bill' }, { status: 500 });
  }
}
