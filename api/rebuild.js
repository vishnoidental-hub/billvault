// POST /api/rebuild — Rebuilds bills-index.json from Google Drive files (Admin only)
import { rebuildIndexFromDrive } from './_drive.js';
import { requireAuth } from './_auth.js';

export async function POST(request) {
  try {
    const auth = await requireAuth(request, { role: 'admin' });
    if (!auth.ok) return auth.response;

    const bills = await rebuildIndexFromDrive(auth.token, auth.cfg.rootFolderName);
    return Response.json({ count: bills.length, bills });
  } catch (err) {
    console.error('POST /api/rebuild error:', err);
    return Response.json({ error: err.message || 'Failed to rebuild Drive index' }, { status: 500 });
  }
}
