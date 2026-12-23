// GET /api/status — Check global Google Drive & AI Vision configuration status
import { getEnvConfig, getAccessToken, resolveGeminiConfig } from './_drive.js';

export async function GET(request) {
  try {
    const cfg = getEnvConfig();
    const url = new URL(request.url);
    const pinProvided = (request.headers.get('x-billvault-pin') || '').trim();
    const pinValid = !cfg.appPin || pinProvided === cfg.appPin;

    let aiVisionConfigured = false;
    let aiModel = null;
    let aiPrecisionMode = 'high';

    try {
      const resolved = await resolveGeminiConfig(
        cfg.isConfigured && pinValid ? () => getAccessToken() : null,
        cfg.rootFolderName
      );
      aiVisionConfigured = Boolean(resolved.apiKey);
      aiModel = resolved.verifiedModel || null;
      aiPrecisionMode = resolved.precisionMode || 'high';
    } catch {
      // ignore
    }

    return Response.json({
      configured: cfg.isConfigured,
      hasClientCreds: cfg.hasClientCreds,
      missing: cfg.missing,
      rootFolderName: cfg.rootFolderName,
      pinRequired: Boolean(cfg.appPin),
      pinValid,
      aiVisionConfigured,
      aiModel,
      aiPrecisionMode,
      origin: url.origin
    });
  } catch (err) {
    console.error('GET /api/status error:', err);
    return Response.json({ error: err.message || 'Status check failed' }, { status: 500 });
  }
}
