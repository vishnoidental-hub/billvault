// POST /api/rebuild — Rebuilds bills-index.json from Google Drive files
import { getEnvConfig, verifyPin, getAccessToken, rebuildIndexFromDrive } from './_drive.js';

export async function POST(request) {
  try {
    const pin = verifyPin(request);
    if (!pin.ok) return pin.response;

    const cfg = getEnvConfig();
    if (!cfg.isConfigured) {
      return Response.json({ error: 'Global Google Drive is not configured.' }, { status: 503 });
    }

    const token = await getAccessToken();
    const bills = await rebuildIndexFromDrive(token, cfg.rootFolderName);
    return Response.json({ count: bills.length, bills });
  } catch (err) {
    console.error('POST /api/rebuild error:', err);
    return Response.json({ error: err.message || 'Failed to rebuild Drive index' }, { status: 500 });
  }
}
