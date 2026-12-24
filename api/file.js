// GET /api/file?id=<driveFileId> — Streams receipt file from global Google Drive
import { getEnvConfig, verifyPin, getAccessToken, driveFetch } from './_drive.js';

const DRIVE_API = 'https://www.googleapis.com/drive/v3';

export async function GET(request) {
  try {
    const pin = verifyPin(request);
    if (!pin.ok) return pin.response;

    const cfg = getEnvConfig();
    if (!cfg.isConfigured) {
      return Response.json({ error: 'Global Google Drive is not configured.' }, { status: 503 });
    }

    const url = new URL(request.url);
    const fileId = (url.searchParams.get('id') || '').trim();
    const mimeHint = url.searchParams.get('mime') || '';
    const fileName = url.searchParams.get('name') || 'receipt';
    const download = url.searchParams.get('download') === '1';

    if (!fileId || !/^[a-zA-Z0-9_-]+$/.test(fileId)) {
      return Response.json({ error: 'Invalid file id.' }, { status: 400 });
    }

    const token = await getAccessToken();
    const driveRes = await driveFetch(token, `${DRIVE_API}/files/${fileId}?alt=media`);

    if (!driveRes.ok) {
      const txt = await driveRes.text();
      console.error('Drive file stream failed:', driveRes.status, txt);
      return Response.json({ error: 'Could not retrieve file from Google Drive.' }, { status: driveRes.status });
    }

    const headers = new Headers();
    headers.set('Content-Type', driveRes.headers.get('content-type') || mimeHint || 'application/octet-stream');
    // Drive file IDs are immutable attachments; allow private browser HTTP cache for instant repeat previews
    headers.set('Cache-Control', 'private, max-age=31536000, immutable');
    headers.set('Vary', 'x-billvault-pin');
    const safeName = fileName.replace(/["\r\n]/g, '');
    headers.set('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${safeName}"`);

    return new Response(driveRes.body, {
      status: 200,
      headers
    });
  } catch (err) {
    console.error('GET /api/file error:', err);
    return Response.json({ error: err.message || 'Failed to load file' }, { status: 500 });
  }
}
