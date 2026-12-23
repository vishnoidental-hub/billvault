// GET / POST /api/ai-config — Save & verify global Gemini API key in private server-side Google Drive config
// Takes effect immediately across all devices without needing a Vercel redeploy!
import {
  getEnvConfig,
  verifyPin,
  getAccessToken,
  loadServerAiConfig,
  saveServerAiConfig,
  getEnvGeminiKey
} from './_drive.js';

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const PREFERRED_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.1-pro-preview',
  'gemini-3.6-flash',
  'gemini-3-flash-preview'
];

async function verifyGeminiKey(apiKey) {
  const res = await fetch(`${GEMINI_BASE}/models`, {
    headers: { 'x-goog-api-key': apiKey }
  });
  if (!res.ok) {
    let msg = `Invalid Gemini API key (HTTP ${res.status}).`;
    try {
      const err = await res.json();
      if (err?.error?.message) msg = err.error.message;
    } catch {}
    throw new Error(msg);
  }
  const data = await res.json();
  const available = new Set(
    (data.models || [])
      .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => String(m.name || '').replace(/^models\//, ''))
  );

  let chosen = PREFERRED_MODELS.find(m => available.has(m));
  if (!chosen) {
    chosen = Array.from(available).find(m => m.startsWith('gemini-') && !m.includes('tts') && !m.includes('embedding') && !m.includes('image'));
  }
  return {
    verifiedModel: chosen || 'gemini-3.8-flash',
    totalModels: available.size
  };
}

export async function GET(request) {
  try {
    const pin = verifyPin(request);
    if (!pin.ok) return pin.response;

    const envKey = getEnvGeminiKey();
    if (envKey) {
      return Response.json({
        configured: true,
        source: 'vercel_env',
        precisionMode: 'high'
      });
    }

    const cfg = getEnvConfig();
    if (!cfg.isConfigured) {
      return Response.json({ configured: false, source: 'none' });
    }

    const token = await getAccessToken();
    const saved = await loadServerAiConfig(token, cfg.rootFolderName);
    return Response.json({
      configured: Boolean(saved?.geminiApiKey),
      source: saved?.geminiApiKey ? 'drive_global' : 'none',
      verifiedModel: saved?.verifiedModel || null,
      precisionMode: saved?.precisionMode || 'high'
    });
  } catch (err) {
    console.error('GET /api/ai-config error:', err);
    return Response.json({ error: err.message || 'Failed to read AI config' }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const pin = verifyPin(request);
    if (!pin.ok) return pin.response;

    const cfg = getEnvConfig();
    if (!cfg.isConfigured) {
      return Response.json({ error: 'Global Google Drive must be connected first.' }, { status: 503 });
    }

    const body = await request.json();
    const rawKey = String(body?.apiKey || '').trim();
    const precisionMode = body?.precisionMode === 'pro' ? 'pro' : 'high';

    const token = await getAccessToken();
    const existing = await loadServerAiConfig(token, cfg.rootFolderName);
    const keyToUse = rawKey || existing?.geminiApiKey || getEnvGeminiKey();

    if (!keyToUse) {
      return Response.json({ error: 'Please paste a valid Gemini API key (starts with AIzaSy...).' }, { status: 400 });
    }

    const { verifiedModel } = await verifyGeminiKey(keyToUse);

    await saveServerAiConfig(
      token,
      {
        geminiApiKey: rawKey ? rawKey : (existing?.geminiApiKey || ''),
        verifiedModel,
        precisionMode,
        updatedAt: new Date().toISOString()
      },
      cfg.rootFolderName
    );

    return Response.json({
      ok: true,
      configured: true,
      verifiedModel,
      precisionMode
    });
  } catch (err) {
    console.error('POST /api/ai-config error:', err);
    return Response.json({ error: err.message || 'Failed to verify and save Gemini API key' }, { status: 400 });
  }
}
