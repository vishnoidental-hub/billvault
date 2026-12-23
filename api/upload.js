// POST /api/upload — Uploads a receipt file into Bills/YYYY/MM-Month/YYYY-MM-DD/ on global Google Drive
import {
  getEnvConfig,
  verifyPin,
  getAccessToken,
  driveFetch,
  ensureDateFolderHierarchy,
  buildDriveFileName,
  normalizeFirmName
} from './_drive.js';

const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';

export async function POST(request) {
  try {
    const pin = verifyPin(request);
    if (!pin.ok) return pin.response;

    const cfg = getEnvConfig();
    if (!cfg.isConfigured) {
      return Response.json({ error: 'Global Google Drive is not configured.' }, { status: 503 });
    }

    const contentType = request.headers.get('content-type') || '';
    const token = await getAccessToken();

    // Mode A: Resumable upload session for large files (> 3.8 MB)
    if (contentType.includes('application/json')) {
      const body = await request.json();
      const { bill, originalName, mimeType, fileSize, index = 0 } = body;
      if (!bill?.date || !bill?.vendor) {
        return Response.json({ error: 'Bill metadata is required.' }, { status: 400 });
      }
      const safeFirm = normalizeFirmName(bill.firm);
      const hierarchy = await ensureDateFolderHierarchy(token, bill.date, cfg.rootFolderName, safeFirm);
      const driveName = buildDriveFileName(bill, originalName || 'receipt.pdf', Number(index) || 0);
      const metadata = {
        name: driveName,
        parents: [hierarchy.dateId],
        description: `[${safeFirm}] ${bill.vendor} | Bill Date: ${bill.date}${bill.dueDate ? ' | Due: ' + bill.dueDate : ''} | Entered: ${bill.enteredDate || bill.date} | ${bill.currency || 'INR'} ${bill.amount || 0}${bill.notes ? ' — ' + bill.notes : ''}`,
        appProperties: {
          billVault: 'true',
          billId: String(bill.id || ''),
          billFirm: safeFirm.slice(0, 80),
          billDate: String(bill.date),
          dueDate: String(bill.dueDate || ''),
          enteredDate: String(bill.enteredDate || new Date().toISOString().slice(0, 10)),
          billVendor: String(bill.vendor || '').slice(0, 100),
          billAmount: String(bill.amount || 0),
          billCurrency: String(bill.currency || 'INR'),
          billCategory: String(bill.category || 'other')
        }
      };

      const initHeaders = {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mimeType || 'application/octet-stream'
      };
      if (fileSize) initHeaders['X-Upload-Content-Length'] = String(fileSize);
      const reqOrigin = request.headers.get('origin');
      if (reqOrigin) initHeaders['Origin'] = reqOrigin;

      const initRes = await driveFetch(
        token,
        `${DRIVE_UPLOAD_API}/files?uploadType=resumable&fields=id,name,mimeType,size,webViewLink,parents`,
        {
          method: 'POST',
          headers: initHeaders,
          body: JSON.stringify(metadata)
        }
      );

      if (!initRes.ok) {
        const txt = await initRes.text();
        throw new Error(`Could not start Google Drive upload session: ${txt}`);
      }

      const uploadUrl = initRes.headers.get('location');
      return Response.json({
        uploadUrl,
        driveName,
        firmId: hierarchy.firmId,
        folderId: hierarchy.dateId,
        folderPath: hierarchy.pathString
      });
    }

    // Mode B: Direct multipart/form-data upload through Vercel Function
    const form = await request.formData();
    const file = form.get('file');
    if (!file || typeof file === 'string') {
      return Response.json({ error: 'Missing file in form data.' }, { status: 400 });
    }

    const safeFirm = normalizeFirmName(form.get('firm'));
    const bill = {
      id: String(form.get('billId') || ''),
      firm: safeFirm,
      date: String(form.get('date') || ''),
      dueDate: String(form.get('dueDate') || ''),
      enteredDate: String(form.get('enteredDate') || new Date().toISOString().slice(0, 10)),
      vendor: String(form.get('vendor') || 'Bill'),
      amount: Number(form.get('amount') || 0),
      currency: String(form.get('currency') || 'INR'),
      category: String(form.get('category') || 'other'),
      notes: String(form.get('notes') || '')
    };
    const index = Number(form.get('index') || 0);
    const originalName = String(form.get('originalName') || file.name || 'receipt.jpg');
    const mimeType = file.type || 'application/octet-stream';

    const hierarchy = await ensureDateFolderHierarchy(token, bill.date, cfg.rootFolderName, safeFirm);
    const driveName = buildDriveFileName(bill, originalName, index);

    const metadata = {
      name: driveName,
      parents: [hierarchy.dateId],
      description: `[${safeFirm}] ${bill.vendor} | Bill Date: ${bill.date}${bill.dueDate ? ' | Due: ' + bill.dueDate : ''} | Entered: ${bill.enteredDate} | ${bill.currency} ${bill.amount}${bill.notes ? ' — ' + bill.notes : ''}`,
      appProperties: {
        billVault: 'true',
        billId: bill.id,
        billFirm: safeFirm.slice(0, 80),
        billDate: bill.date,
        dueDate: bill.dueDate,
        enteredDate: bill.enteredDate,
        billVendor: bill.vendor.slice(0, 100),
        billAmount: String(bill.amount),
        billCurrency: bill.currency,
        billCategory: bill.category
      }
    };

    const boundary = 'billvault_srv_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
    const headerPart =
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`;
    const footerPart = `\r\n--${boundary}--`;

    const fileBytes = await file.arrayBuffer();
    const bodyBlob = new Blob([headerPart, fileBytes, footerPart], {
      type: `multipart/related; boundary=${boundary}`
    });

    const uploadRes = await driveFetch(
      token,
      `${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id,name,mimeType,size,webViewLink,parents`,
      {
        method: 'POST',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body: bodyBlob
      }
    );

    if (!uploadRes.ok) {
      const txt = await uploadRes.text();
      throw new Error(`Failed to upload "${originalName}" to Google Drive: ${txt}`);
    }

    const uploaded = await uploadRes.json();
    return Response.json({
      file: {
        id: uploaded.id,
        driveFileId: uploaded.id,
        name: uploaded.name,
        originalName,
        mimeType: uploaded.mimeType || mimeType,
        size: Number(uploaded.size) || fileBytes.byteLength,
        webViewLink: uploaded.webViewLink || `https://drive.google.com/file/d/${uploaded.id}/view`,
        folderId: hierarchy.dateId,
        folderPath: hierarchy.pathString
      }
    });
  } catch (err) {
    console.error('POST /api/upload error:', err);
    return Response.json({ error: err.message || 'Upload failed' }, { status: 500 });
  }
}
