// GET /api/file?id=<driveFileId> — Streams receipt file from global Google Drive (Admin & User)
import { driveFetch } from './_drive.js';
import { requireAuth } from './_auth.js';

const DRIVE_API = 'https://www.googleapis.com/drive/v3';

export async function GET(request) {
  try {
    const auth = await requireAuth(request);
    if (!auth.ok) return auth.response;

    const url = new URL(request.url);
    const fileId = (url.searchParams.get('id') || '').trim();
    const mimeHint = url.searchParams.get('mime') || '';
    const fileName = url.searchParams.get('name') || 'receipt';
    const download = url.searchParams.get('download') === '1';

    if (!fileId || !/^[a-zA-Z0-9_-]+$/.test(fileId)) {
      return Response.json({ error: 'Invalid file id.' }, { status: 400 });
    }

    const token = auth.token;
    const driveRes = await driveFetch(token, `${DRIVE_API}/files/${fileId}?alt=media`);

    if (!driveRes.ok) {
      const txt = await driveRes.text();
      console.error('Drive file stream failed:', driveRes.status, txt);
      return Response.json({ error: 'Could not retrieve file from Google Drive.' }, { status: driveRes.status });
    }

    const headers = new Headers();
    headers.set('Content-Type', driveRes.headers.get('content-type') || mimeHint || 'application/octet-stream');
    // Do not persist authenticated receipt files in browser HTTP cache across user sign-outs
    headers.set('Cache-Control', 'private, no-store');
    headers.set('Vary', 'Cookie');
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
