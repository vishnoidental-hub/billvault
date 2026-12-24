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

const PREFERRED_FLASH_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3-flash-preview',
  'gemini-2.5-flash'
];

const PREFERRED_PRO_MODELS = [
  'gemini-3.1-pro-preview',
  'gemini-3.1-pro',
  'gemini-3.8-flash',
  'gemini-3-flash-preview',
  'gemini-2.5-flash'
];

async function verifyGeminiKey(apiKey, precisionMode = 'high') {
  const res = await fetch(`${GEMINI_BASE}/models`, {
    headers: { 'x-goog-api-key': apiKey },
    signal: AbortSignal.timeout(10000)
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

  const preferred = precisionMode === 'pro' ? PREFERRED_PRO_MODELS : PREFERRED_FLASH_MODELS;
  let chosen = preferred.find(m => available.has(m));
  if (!chosen) {
    const candidates = Array.from(available)
      .filter(m => m.startsWith('gemini-') && !/tts|embedding|image|audio|live/i.test(m))
      .sort((a, b) => b.localeCompare(a));
    chosen = precisionMode === 'pro'
      ? candidates[0]
      : (candidates.find(m => m.includes('flash')) || candidates[0]);
  }
  return {
    verifiedModel: chosen || (precisionMode === 'pro' ? 'gemini-3.1-pro-preview' : 'gemini-3.8-flash'),
    totalModels: available.size
  };
}

export async function GET(request) {
  try {
    const pin = verifyPin(request);
    if (!pin.ok) return pin.response;

    const envKey = getEnvGeminiKey();
    const cfg = getEnvConfig();
    if (!cfg.isConfigured) {
      return Response.json({
        configured: Boolean(envKey),
        source: envKey ? 'vercel_env' : 'none',
        precisionMode: 'high'
      });
    }

    const token = await getAccessToken();
    const saved = await loadServerAiConfig(token, cfg.rootFolderName);
    const hasKey = Boolean(saved?.geminiApiKey || envKey);
    return Response.json({
      configured: hasKey,
      source: saved?.geminiApiKey ? 'drive_global' : (envKey ? 'vercel_env' : 'none'),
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

    const { verifiedModel } = await verifyGeminiKey(keyToUse, precisionMode);

    await saveServerAiConfig(
      token,
      {
        geminiApiKey: rawKey ? rawKey : (existing?.geminiApiKey || ''),
        verifiedModel,
        precisionMode,
        updatedAt: new Date().toISOString()
      },
      cfg.rootFolderName,
      existing?._fileId || null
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
