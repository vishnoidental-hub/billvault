// GET /api/auth/callback — Exchanges one-time OAuth code for global GOOGLE_REFRESH_TOKEN
import { getEnvConfig } from '../_drive.js';

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export async function GET(request) {
  try {
    const cfg = getEnvConfig();
    const url = new URL(request.url);
    const code = url.searchParams.get('code');
    const oauthErr = url.searchParams.get('error');

    if (oauthErr) {
      return new Response(
        `<!doctype html><html><body style="font-family:system-ui;max-width:620px;margin:48px auto;padding:0 20px;">
          <h2 style="color:#dc2626;">Google Sign-In Error</h2>
          <p>${esc(oauthErr)}</p>
          <p><a href="/">← Back to BillVault</a></p>
        </body></html>`,
        { status: 400, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
      );
    }

    if (!code) {
      return new Response('Missing authorization code.', { status: 400 });
    }

    if (!cfg.clientId || !cfg.clientSecret) {
      return new Response('Missing GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET in Vercel.', { status: 500 });
    }

    const redirectUri = `${url.origin}/api/auth/callback`;
    const body = new URLSearchParams({
      code,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code'
    });

    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    });

    const data = await tokenRes.json();
    if (!tokenRes.ok || !data.refresh_token) {
      console.error('OAuth callback token exchange failed:', data);
      return new Response(
        `<!doctype html><html><body style="font-family:system-ui;max-width:640px;margin:48px auto;padding:0 20px;line-height:1.6;">
          <h2 style="color:#dc2626;">Could not retrieve Refresh Token</h2>
          <pre style="background:#fef2f2;padding:12px;border-radius:8px;overflow:auto;">${esc(JSON.stringify(data, null, 2))}</pre>
          <p>Make sure <code>${esc(redirectUri)}</code> is added under <strong>Authorized redirect URIs</strong> in Google Cloud Console and try again.</p>
          <p><a href="/api/auth/start?force=1">Try Again</a> &nbsp;|&nbsp; <a href="/">← Back to BillVault</a></p>
        </body></html>`,
        { status: 400, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
      );
    }

    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>BillVault Global Google Drive Token</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background:#f8fafc; color:#0f172a; margin:0; padding:32px 16px; }
    .card { max-width:660px; margin:0 auto; background:#fff; border:1px solid #e2e8f0; border-radius:16px; padding:28px; box-shadow:0 6px 24px rgba(15,23,42,.06); }
    h1 { margin:0 0 8px; font-size:22px; color:#0f766e; }
    .token-box { background:#f0fdfa; border:1px solid #99f6e4; border-radius:10px; padding:14px; font-family:ui-monospace,Consolas,monospace; font-size:13px; word-break:break-all; margin:16px 0; }
    .btn { background:#0f766e; color:#fff; border:none; border-radius:8px; padding:10px 18px; font-size:14px; font-weight:600; cursor:pointer; }
    .btn:hover { background:#0d655e; }
    ol { line-height:1.7; padding-left:20px; }
    code { background:#f1f5f9; padding:2px 6px; border-radius:4px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>✅ Global Google Drive Token Generated!</h1>
    <p>Copy the refresh token below and save it once in Vercel so <strong>every device connects automatically</strong> without ever asking to sign in again.</p>
    <div class="token-box" id="tok">${esc(data.refresh_token)}</div>
    <button class="btn" onclick="navigator.clipboard.writeText(document.getElementById('tok').textContent).then(()=>this.textContent='✅ Copied!')">Copy Refresh Token</button>
    <h3 style="margin-top:24px;">Final Step (30 seconds):</h3>
    <ol>
      <li>Open your project on <strong>Vercel → Settings → Environment Variables</strong>.</li>
      <li>Add a new variable:
        <br/>Name: <code>GOOGLE_REFRESH_TOKEN</code>
        <br/>Value: <em>(paste the copied token above)</em>
      </li>
      <li>Go to <strong>Deployments</strong> → click <strong>⋯ → Redeploy</strong> on the latest deployment.</li>
      <li>Open <a href="/">BillVault</a> on any phone or computer — it will now connect to your Google Drive automatically!</li>
    </ol>
    <p style="font-size:12.5px;color:#64748b;margin-top:18px;">
      <strong>Tip:</strong> In Google Cloud Console → <em>Google Auth Platform → Audience</em>, click <strong>Publish App</strong> so your refresh token does not expire every 7 days.
    </p>
  </div>
</body>
</html>`;

    return new Response(html, {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }
    });
  } catch (err) {
    console.error('GET /api/auth/callback error:', err);
    return Response.json({ error: err.message || 'OAuth callback failed' }, { status: 500 });
  }
}
