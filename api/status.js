// GET /api/status — Check global Google Drive configuration status
import { getEnvConfig } from './_drive.js';

export async function GET(request) {
  try {
    const cfg = getEnvConfig();
    const url = new URL(request.url);
    const pinProvided = (request.headers.get('x-billvault-pin') || '').trim();
    const pinValid = !cfg.appPin || pinProvided === cfg.appPin;

    return Response.json({
      configured: cfg.isConfigured,
      hasClientCreds: cfg.hasClientCreds,
      missing: cfg.missing,
      rootFolderName: cfg.rootFolderName,
      pinRequired: Boolean(cfg.appPin),
      pinValid,
      origin: url.origin
    });
  } catch (err) {
    console.error('GET /api/status error:', err);
    return Response.json({ error: err.message || 'Status check failed' }, { status: 500 });
  }
}
