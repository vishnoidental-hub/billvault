// GET /api/status — Check global Google Drive, Auth session & AI Vision configuration status
import { getEnvConfig, resolveGeminiConfig } from './_drive.js';
import { resolveAuthContext, buildClearCookieHeader } from './_auth.js';

export async function GET(request) {
  try {
    const cfg = getEnvConfig();
    const url = new URL(request.url);
    const ctx = await resolveAuthContext(request);
    const isAdmin = Boolean(ctx.authenticated && ctx.user?.role === 'admin');

    let aiVisionConfigured = false;
    let aiModel = null;
    let aiPrecisionMode = 'high';

    if (cfg.isConfigured && isAdmin) {
      try {
        const resolved = await resolveGeminiConfig(
          () => Promise.resolve(ctx.token),
          cfg.rootFolderName
        );
        aiVisionConfigured = Boolean(resolved.apiKey);
        aiModel = resolved.verifiedModel || null;
        aiPrecisionMode = resolved.precisionMode || 'high';
      } catch {
        // ignore
      }
    }

    const headers = new Headers({ 'Cache-Control': 'no-store' });
    if (ctx.cookieInvalid) headers.set('Set-Cookie', buildClearCookieHeader(request));

    return Response.json(
      {
        configured: cfg.isConfigured,
        hasClientCreds: cfg.hasClientCreds,
        missing: cfg.missing,
        rootFolderName: cfg.rootFolderName,
        needsSetup: ctx.needsSetup,
        authenticated: ctx.authenticated,
        user: ctx.user,
        pinRequiredForSetup: Boolean(cfg.appPin),
        aiVisionConfigured,
        aiModel,
        aiPrecisionMode,
        origin: url.origin
      },
      { headers }
    );
  } catch (err) {
    console.error('GET /api/status error:', err);
    return Response.json({ error: err.message || 'Status check failed' }, { status: 500 });
  }
}
