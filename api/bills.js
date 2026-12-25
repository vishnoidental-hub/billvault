// GET, POST, PATCH, DELETE /api/bills — Fast Global Google Drive Bills CRUD + Single-Call Bootstrap (RBAC Protected)
import { metric } from '@vercel/functions';
import {
  getEnvConfig,
  fetchDriveAccountInfo,
  loadBillsIndex,
  saveBillsIndex,
  ensureDateFolderHierarchy,
  moveFileToDateFolder,
  trashFile,
  normalizeFirmName,
  getDateFolderSegments,
  resolveGeminiConfig,
  safeWaitUntil
} from './_drive.js';
import { resolveAuthContext, requireAuth, buildClearCookieHeader } from './_auth.js';

export async function GET(request) {
  try {
    const cfg = getEnvConfig();
    const url = new URL(request.url);
    const forceRefresh = url.searchParams.get('refresh') === '1';

    if (!cfg.isConfigured) {
      return Response.json(
        {
          configured: false,
          hasClientCreds: cfg.hasClientCreds,
          missing: cfg.missing,
          rootFolderName: cfg.rootFolderName,
          needsSetup: false,
          authenticated: false,
          user: null,
          pinRequiredForSetup: Boolean(cfg.appPin),
          aiVisionConfigured: false,
          aiModel: null,
          aiPrecisionMode: 'high',
          bills: []
        },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const ctx = await resolveAuthContext(request, { bypassUsersCache: forceRefresh });
    const headers = new Headers({ 'Cache-Control': 'no-store' });
    if (ctx.cookieInvalid) {
      headers.set('Set-Cookie', buildClearCookieHeader(request));
    }

    if (ctx.needsSetup) {
      return Response.json(
        {
          error: 'Create the first Admin account to activate BillVault.',
          code: 'SETUP_REQUIRED',
          configured: true,
          hasClientCreds: cfg.hasClientCreds,
          missing: [],
          rootFolderName: cfg.rootFolderName,
          needsSetup: true,
          authenticated: false,
          user: null,
          pinRequiredForSetup: Boolean(cfg.appPin),
          bills: []
        },
        { status: 401, headers }
      );
    }

    if (!ctx.authenticated || !ctx.user) {
      return Response.json(
        {
          error: 'Please sign in to access BillVault.',
          code: 'AUTH_REQUIRED',
          configured: true,
          hasClientCreds: cfg.hasClientCreds,
          missing: [],
          rootFolderName: cfg.rootFolderName,
          needsSetup: false,
          authenticated: false,
          user: null,
          bills: []
        },
        { status: 401, headers }
      );
    }

    const token = ctx.token;
    const isAdmin = ctx.user.role === 'admin';

    // Fetch index (plus admin-only account info & AI config in parallel on admin sessions)
    const [{ bills, rootFolderId }, account, aiConf] = await Promise.all([
      loadBillsIndex(token, cfg.rootFolderName, { bypassCache: forceRefresh }),
      isAdmin ? fetchDriveAccountInfo(token, { bypassCache: forceRefresh }) : Promise.resolve(null),
      isAdmin
        ? resolveGeminiConfig(() => Promise.resolve(token), cfg.rootFolderName, { bypassCache: forceRefresh }).catch(() => ({
            apiKey: '',
            verifiedModel: null,
            precisionMode: 'high'
          }))
        : Promise.resolve(null)
    ]);

    return Response.json(
      {
        configured: true,
        hasClientCreds: cfg.hasClientCreds,
        missing: [],
        needsSetup: false,
        authenticated: true,
        user: ctx.user,
        userCount: isAdmin ? ctx.users.length : null,
        rootFolderName: cfg.rootFolderName,
        rootFolderId: isAdmin ? rootFolderId : null,
        account: isAdmin ? account : null,
        aiVisionConfigured: isAdmin ? Boolean(aiConf?.apiKey) : false,
        aiModel: isAdmin ? (aiConf?.verifiedModel || null) : null,
        aiPrecisionMode: isAdmin ? (aiConf?.precisionMode || 'high') : 'high',
        bills
      },
      { headers }
    );
  } catch (err) {
    console.error('GET /api/bills error:', err);
    return Response.json({ error: err.message || 'Failed to load bills from Google Drive' }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const auth = await requireAuth(request, { role: 'admin' });
    if (!auth.ok) return auth.response;

    const cfg = auth.cfg;
    const body = await request.json();
    const billInput = body?.bill;
    const removedFileIds = Array.isArray(body?.removedFileIds) ? body.removedFileIds : [];

    if (!billInput?.date || !billInput?.vendor) {
      return Response.json({ error: 'Bill date and vendor are required.' }, { status: 400 });
    }

    const token = auth.token;
    // Read latest bills-index directly from Drive (using cached token & cached fileId -> 1 fast GET)
    const { bills, indexFileId } = await loadBillsIndex(token, cfg.rootFolderName, { skipIndexCache: true });
    const knownFirms = Array.from(new Set(bills.map(b => b.firm).filter(Boolean)));

    const id = billInput.id || crypto.randomUUID();
    const now = new Date().toISOString();
    const existingBill = bills.find(b => b.id === id);
    const safeFirm = normalizeFirmName(billInput.firm, knownFirms);
    const seg = getDateFolderSegments(billInput.date, cfg.rootFolderName, safeFirm);

    const firmChanged = Boolean(existingBill && normalizeFirmName(existingBill.firm) !== safeFirm);
    const dateChanged = Boolean(existingBill && existingBill.date !== billInput.date);

    // Fast path: reuse verified folderId/firmId if path matches or date & firm didn't change
    let hierarchy = null;
    if (existingBill && !firmChanged && !dateChanged && existingBill.folderId) {
      hierarchy = {
        firmId: existingBill.firmId || billInput.firmId || null,
        dateId: existingBill.folderId,
        pathString: existingBill.folderPath || seg.pathString
      };
    } else if (billInput.folderId && billInput.folderPath === seg.pathString) {
      hierarchy = {
        firmId: billInput.firmId || null,
        dateId: billInput.folderId,
        pathString: seg.pathString
      };
    } else {
      hierarchy = await ensureDateFolderHierarchy(token, billInput.date, cfg.rootFolderName, safeFirm);
    }

    let finalFiles = (Array.isArray(billInput.files) ? billInput.files : []).filter(
      f => !removedFileIds.includes(f.id) && !removedFileIds.includes(f.driveFileId)
    );

    // Move existing attachments in parallel if bill date or firm changed
    if ((dateChanged || firmChanged) && finalFiles.length > 0) {
      finalFiles = await Promise.all(
        finalFiles.map(async (f) => {
          if (f.driveFileId && f.folderId !== hierarchy.dateId) {
            const moved = await moveFileToDateFolder(
              token,
              f.driveFileId,
              f.folderId,
              billInput.date,
              cfg.rootFolderName,
              safeFirm,
              hierarchy
            );
            return { ...f, folderId: moved.folderId, folderPath: moved.folderPath };
          }
          return { ...f, folderPath: hierarchy.pathString };
        })
      );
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
      createdBy: existingBill?.createdBy || auth.user.username,
      updatedBy: auth.user.username,
      createdAt: existingBill?.createdAt || billInput.createdAt || now,
      updatedAt: now
    };

    const nextBills = existingBill
      ? bills.map(b => (b.id === id ? billRecord : b))
      : [billRecord, ...bills];

    nextBills.sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || ''));

    await saveBillsIndex(token, nextBills, cfg.rootFolderName, indexFileId);
    metric('bills.saved', 1, { outcome: 'success', mode: existingBill ? 'update' : 'create' });

    // Trash removed attachments in parallel in the background so the user gets an instant response
    const validRemoved = removedFileIds.filter(Boolean);
    if (validRemoved.length > 0) {
      safeWaitUntil(Promise.all(validRemoved.map(fid => trashFile(token, fid))));
    }

    return Response.json({
      bill: billRecord,
      bills: nextBills
    });
  } catch (err) {
    console.error('POST /api/bills error:', err);
    metric('bills.saved', 1, { outcome: 'error' });
    return Response.json({ error: err.message || 'Failed to save bill' }, { status: 500 });
  }
}

// Fast-path PATCH /api/bills — Instant Mark Paid / Unpaid with ZERO Drive folder lookups (Admin only)
export async function PATCH(request) {
  try {
    const auth = await requireAuth(request, { role: 'admin' });
    if (!auth.ok) return auth.response;

    const cfg = auth.cfg;
    const body = await request.json();
    const id = String(body?.id || '').trim();
    if (!id) {
      return Response.json({ error: 'Missing bill id.' }, { status: 400 });
    }

    const token = auth.token;
    const { bills, indexFileId } = await loadBillsIndex(token, cfg.rootFolderName, { skipIndexCache: true });
    const existing = bills.find(b => b.id === id);
    if (!existing) {
      return Response.json({ error: 'Bill not found.' }, { status: 404 });
    }

    const now = new Date().toISOString();
    const paid = Boolean(body.paid);
    const updated = {
      ...existing,
      paid,
      paidAt: paid ? (existing.paidAt || now) : null,
      updatedBy: auth.user.username,
      updatedAt: now
    };

    const nextBills = bills.map(b => (b.id === id ? updated : b));
    await saveBillsIndex(token, nextBills, cfg.rootFolderName, indexFileId);
    metric('bills.paid_toggled', 1, { paid: String(paid) });

    return Response.json({ bill: updated, bills: nextBills });
  } catch (err) {
    console.error('PATCH /api/bills error:', err);
    return Response.json({ error: err.message || 'Failed to update payment status' }, { status: 500 });
  }
}

export async function DELETE(request) {
  try {
    const auth = await requireAuth(request, { role: 'admin' });
    if (!auth.ok) return auth.response;

    const cfg = auth.cfg;
    const url = new URL(request.url);
    const billId = url.searchParams.get('id');
    if (!billId) {
      return Response.json({ error: 'Missing bill id.' }, { status: 400 });
    }

    const token = auth.token;
    const { bills, indexFileId } = await loadBillsIndex(token, cfg.rootFolderName, { skipIndexCache: true });
    const target = bills.find(b => b.id === billId);

    const nextBills = bills.filter(b => b.id !== billId);
    await saveBillsIndex(token, nextBills, cfg.rootFolderName, indexFileId);
    metric('bills.deleted', 1, { outcome: 'success' });

    // Move Drive attachments to Trash concurrently in background so Delete feels instant
    const fileIdsToTrash = (target?.files || []).map(f => f.driveFileId).filter(Boolean);
    if (fileIdsToTrash.length > 0) {
      safeWaitUntil(Promise.all(fileIdsToTrash.map(fid => trashFile(token, fid))));
    }

    return Response.json({ deletedId: billId, bills: nextBills });
  } catch (err) {
    console.error('DELETE /api/bills error:', err);
    metric('bills.deleted', 1, { outcome: 'error' });
    return Response.json({ error: err.message || 'Failed to delete bill' }, { status: 500 });
  }
}
