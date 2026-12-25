// GET /api/auth/start — One-time admin helper to generate a global GOOGLE_REFRESH_TOKEN
import { getEnvConfig } from '../_drive.js';
import { resolveAuthContext } from '../_auth.js';

const SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile'
].join(' ');

export async function GET(request) {
  try {
    const cfg = getEnvConfig();
    const url = new URL(request.url);
    const force = url.searchParams.get('force') === '1';

    // Once globally configured, require Admin session (when users exist) and ?force=1 so random users aren't sent to OAuth
    if (cfg.isConfigured) {
      const ctx = await resolveAuthContext(request).catch(() => null);
      if (ctx && !ctx.needsSetup && (!ctx.authenticated || ctx.user?.role !== 'admin')) {
        return new Response(
          `<!doctype html><html><body style="font-family:system-ui;max-width:600px;margin:48px auto;padding:0 20px;line-height:1.6;">
            <h2>Admin Sign-In Required</h2>
            <p>Only a signed-in BillVault Admin can manage the global Google Drive OAuth token.</p>
            <p><a href="/">← Back to BillVault</a></p>
          </body></html>`,
          { status: 401, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
        );
      }

      if (!force) {
        return new Response(
          `<!doctype html><html><body style="font-family:system-ui;max-width:600px;margin:48px auto;padding:0 20px;line-height:1.6;">
            <h2>Global Google Drive is already configured</h2>
            <p>BillVault already has a global <code>GOOGLE_REFRESH_TOKEN</code> active. All devices connect automatically.</p>
            <p><a href="/">← Back to BillVault</a> &nbsp;|&nbsp; <a href="/api/auth/start?force=1">Re-generate Refresh Token</a></p>
          </body></html>`,
          { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
        );
      }
    }

    if (!cfg.clientId || !cfg.clientSecret) {
      return new Response(
        `<!doctype html><html><body style="font-family:system-ui;max-width:640px;margin:48px auto;padding:0 20px;line-height:1.6;">
          <h2>Add GOOGLE_CLIENT_ID &amp; GOOGLE_CLIENT_SECRET in Vercel First</h2>
          <p>Before generating your global refresh token, add these two Environment Variables in <strong>Vercel → Project Settings → Environment Variables</strong> and redeploy:</p>
          <ul>
            <li><code>GOOGLE_CLIENT_ID</code> — ${cfg.clientId ? '✅ Set' : '❌ Missing'}</li>
            <li><code>GOOGLE_CLIENT_SECRET</code> — ${cfg.clientSecret ? '✅ Set' : '❌ Missing'}</li>
          </ul>
          <p>Also add this exact <strong>Authorized redirect URI</strong> to your OAuth Client in Google Cloud Console:</p>
          <pre style="background:#f1f5f9;padding:12px;border-radius:8px;">${url.origin}/api/auth/callback</pre>
          <p><a href="/">← Back to BillVault</a></p>
        </body></html>`,
        { status: 400, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
      );
    }

    const redirectUri = `${url.origin}/api/auth/callback`;
    const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    authUrl.searchParams.set('client_id', cfg.clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('scope', SCOPES);
    authUrl.searchParams.set('access_type', 'offline');
    authUrl.searchParams.set('prompt', 'consent');

    return Response.redirect(authUrl.toString(), 302);
  } catch (err) {
    console.error('GET /api/auth/start error:', err);
    return Response.json({ error: err.message || 'Auth start failed' }, { status: 500 });
  }
}
