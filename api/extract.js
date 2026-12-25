// POST /api/extract — High-Speed, High-Precision AI Vision Bill & Invoice Extractor
// Optimized for sub-3s extraction: cached AI config (0 Drive round-trips), Flash-first model
// ordering, bounded Gemini 3 thinkingLevel, compact schema (no discarded CoT fields), and
// cached working-model selection with automatic parameter fallback.
import {
  resolveGeminiConfig,
  getCachedWorkingModel,
  setCachedWorkingModel,
  normalizeFirmName
} from './_drive.js';
import { requireAuth } from './_auth.js';

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';

const ALLOWED_CATEGORIES = [
  'groceries',
  'utilities',
  'dining',
  'medical',
  'travel',
  'housing',
  'shopping',
  'office',
  'subscriptions',
  'other'
];

const ALLOWED_CURRENCIES = ['INR', 'USD', 'EUR', 'GBP', 'CAD', 'AUD', 'AED'];

const FLASH_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3-flash-preview',
  'gemini-2.5-flash'
];

const PRO_MODELS = [
  'gemini-3.1-pro-preview',
  'gemini-3.1-pro',
  'gemini-3.8-flash',
  'gemini-3-flash-preview',
  'gemini-2.5-flash'
];

function isProModel(modelId = '') {
  return /(?:^|-)pro(?:-|$)/i.test(modelId);
}

function getCandidateModels(precisionMode, verifiedModel, cachedWorkingModel) {
  const base = precisionMode === 'pro'
    ? [...PRO_MODELS]
    : [...FLASH_MODELS, 'gemini-3.1-pro-preview'];

  const ordered = [];
  const pushUnique = (m) => {
    if (m && !ordered.includes(m)) ordered.push(m);
  };

  // Prioritize the last known-working model for this tier (avoids repeating 404s)
  if (cachedWorkingModel && (precisionMode === 'pro' || !isProModel(cachedWorkingModel))) {
    pushUnique(cachedWorkingModel);
  }
  // Never force a slow Pro model ahead of Flash when user chose fast/high Flash mode
  if (verifiedModel && (precisionMode === 'pro' || !isProModel(verifiedModel))) {
    pushUnique(verifiedModel);
  }
  for (const m of base) pushUnique(m);
  return ordered;
}

function buildGenerationConfig(modelId, precisionMode, includeThinking = true) {
  const isGemini3Plus = /^gemini-(?:[3-9]|\d{2})/i.test(modelId);
  const isGemini25 = /^gemini-2\.5/i.test(modelId);
  const useProDepth = precisionMode === 'pro' || isProModel(modelId);

  const genConfig = {
    responseMimeType: 'application/json',
    responseSchema: {
      type: 'OBJECT',
      properties: {
        sellerVendorName: { type: 'STRING' },
        billedFirmName: { type: 'STRING' },
        date: { type: 'STRING' },
        dueDate: { type: 'STRING' },
        finalTotalAmount: { type: 'NUMBER' },
        currency: { type: 'STRING' },
        category: { type: 'STRING' },
        invoiceNumber: { type: 'STRING' },
        itemsSummary: { type: 'STRING' }
      },
      required: [
        'sellerVendorName',
        'billedFirmName',
        'date',
        'dueDate',
        'finalTotalAmount',
        'currency',
        'category',
        'invoiceNumber',
        'itemsSummary'
      ]
    }
  };

  // Per Google Gemini 3 docs: omit temperature on Gemini 3+ reasoning models (default 1.0 prevents loops/stalls)
  if (!isGemini3Plus) {
    genConfig.temperature = 0.0;
  }

  if (includeThinking) {
    if (isGemini3Plus) {
      // Bound thinking depth so extraction takes ~1-3s instead of 10-25s default HIGH thinking
      genConfig.thinkingConfig = {
        thinkingLevel: useProDepth ? 'MEDIUM' : 'LOW'
      };
    } else if (isGemini25) {
      genConfig.thinkingConfig = {
        thinkingBudget: useProDepth ? 1024 : 256
      };
    }
  }

  return genConfig;
}

async function discoverFallbackModel(apiKey, precisionMode) {
  try {
    const res = await fetch(`${GEMINI_BASE}/models`, {
      headers: { 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) return null;
    const data = await res.json();
    const models = (data.models || [])
      .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => String(m.name || '').replace(/^models\//, ''))
      .filter(name => name.startsWith('gemini-') && !/tts|embedding|image|audio|live/i.test(name));

    if (precisionMode !== 'pro') {
      const flashOnly = models.filter(m => m.includes('flash')).sort((a, b) => b.localeCompare(a));
      if (flashOnly.length > 0) return flashOnly[0];
    }
    models.sort((a, b) => b.localeCompare(a));
    return models[0] || null;
  } catch {
    return null;
  }
}

async function callGeminiModel(apiKey, modelId, contents, precisionMode) {
  const timeoutMs = isProModel(modelId) ? 45000 : 25000;

  const attempt = async (includeThinking) => {
    const payload = {
      contents,
      generationConfig: buildGenerationConfig(modelId, precisionMode, includeThinking)
    };
    const res = await fetch(`${GEMINI_BASE}/models/${encodeURIComponent(modelId)}:generateContent`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) {
      const errText = await res.text();
      const err = new Error(`Gemini (${modelId}) HTTP ${res.status}: ${errText}`);
      err.status = res.status;
      throw err;
    }
    return await res.json();
  };

  try {
    return await attempt(true);
  } catch (err) {
    // Self-heal if a specific model variant rejects thinkingConfig/thinkingLevel with HTTP 400
    if (err.status === 400 && /thinking|Unknown name|INVALID_ARGUMENT/i.test(err.message) && !/API_KEY_INVALID|API key not valid/i.test(err.message)) {
      return await attempt(false);
    }
    throw err;
  }
}

export async function POST(request) {
  const startedAt = Date.now();
  try {
    const auth = await requireAuth(request, { role: 'admin' });
    if (!auth.ok) return auth.response;

    const cfg = auth.cfg;

    // Parse multipart upload & resolve cached AI config in parallel (0 Drive round-trips on cache hit!)
    const [form, resolved] = await Promise.all([
      request.formData(),
      resolveGeminiConfig(
        () => Promise.resolve(auth.token),
        cfg.rootFolderName
      )
    ]);

    if (!resolved.apiKey) {
      return Response.json(
        {
          aiAvailable: false,
          code: 'NO_GEMINI_KEY',
          error: 'Gemini AI Vision is not activated yet. Paste your free Gemini API key once to activate accurate AI bill reading globally.'
        },
        { status: 422 }
      );
    }

    const file = form.get('file');
    const defaultCurrency = String(form.get('defaultCurrency') || 'INR').toUpperCase();
    const todayISO = String(form.get('todayISO') || new Date().toISOString().slice(0, 10));
    let existingFirms = [];
    try {
      const parsedFirms = JSON.parse(String(form.get('existingFirms') || '[]'));
      if (Array.isArray(parsedFirms)) existingFirms = parsedFirms.filter(Boolean);
    } catch {}

    if (!file || typeof file === 'string') {
      return Response.json({ error: 'Missing bill file.' }, { status: 400 });
    }

    const mimeType = file.type || 'image/jpeg';
    const [arrayBuf, cachedWorkingModel] = await Promise.all([
      file.arrayBuffer(),
      getCachedWorkingModel(resolved.precisionMode)
    ]);
    const base64Data = Buffer.from(arrayBuf).toString('base64');

    const prompt = `Extract exact accounting fields from this Indian/international bill, tax invoice, pharmacy/dental supplier slip, utility bill, or handwritten receipt as JSON:

1. sellerVendorName: Merchant/Supplier/Seller who ISSUED the bill (letterhead/logo/seller GSTIN/"For <Seller>"). Never the buyer.
2. billedFirmName: Buyer/Customer entity ("Bill To"/"Buyer"/"Party"/"M/s"). Strip prefixes (M/s, Bill To), addresses, GSTINs; return clean Title Case name. Existing firms: ${existingFirms.length > 0 ? JSON.stringify(existingFirms) : '[]'} — match exact existing name if same entity (even abbreviated/uppercase). If no buyer/firm is shown (walk-in/cash slip), return "General".
3. date: Bill/Invoice Date as YYYY-MM-DD (NOT Mfg/Exp/Due/DOB). Indian DD/MM/YYYY convention: 05/12/2026 = 2026-12-05 (unless day>12 proves MM/DD/YYYY); expand 2-digit years (22-12-26 -> 2026-12-22). Use "${todayISO}" only if no bill date exists.
4. dueDate: Payment Due Date as YYYY-MM-DD — check printed labels ("Due Date"/"Pay By"/"Last Date"), handwritten pen/marker notes (e.g. "Due 15/1", "D.D. 10-01-27"), or credit terms ("Net 30 days"/"Credit 15 days" -> Bill Date + days). Indian DD/MM/YYYY; infer upcoming year if year omitted. NEVER use product/medicine Expiry Date ("Exp"). Return "" if none.
5. finalTotalAmount: Final payable Grand Total / Net Payable / Bill Amount / handwritten "/-" total as a number (handle Indian lakh commas e.g. 1,25,400.00 -> 125400). Never pick subtotal, GST/tax alone, cash tendered, change, HSN, qty, or phone numbers.
6. currency: One of [${ALLOWED_CURRENCIES.join(', ')}]. Map ₹/Rs/Rs./INR/"/-" -> "INR". Default "${defaultCurrency}".
7. category: Single best from [${ALLOWED_CATEGORIES.join(', ')}] (medical=dental/medical suppliers, pharmacy, surgical, lab; office=stationery/equipment/courier/B2B; utilities=electricity/water/gas; groceries=kirana/dairy/pantry; dining=restaurant/bakery/food; travel=fuel/cab/train/flight; housing=rent/repairs; subscriptions=broadband/mobile/software; shopping=electronics/retail; other).
8. invoiceNumber: Invoice/Bill number if visible, else "".
9. itemsSummary: Concise summary of 1-4 main items/services (max 90 chars).`;

    const contents = [
      {
        parts: [
          {
            inline_data: {
              mime_type: mimeType,
              data: base64Data
            }
          },
          { text: prompt }
        ]
      }
    ];

    const candidates = getCandidateModels(resolved.precisionMode, resolved.verifiedModel, cachedWorkingModel);
    let geminiData = null;
    let usedModel = null;
    let lastErr = null;

    for (const modelId of candidates) {
      try {
        geminiData = await callGeminiModel(resolved.apiKey, modelId, contents, resolved.precisionMode);
        usedModel = modelId;
        break;
      } catch (err) {
        lastErr = err;
        console.error(`Model ${modelId} failed:`, err.message);
        if (err.status === 403 || (err.status === 400 && /API_KEY_INVALID|API key not valid/i.test(err.message))) {
          break;
        }
      }
    }

    if (!geminiData && lastErr && lastErr.status === 404) {
      const discovered = await discoverFallbackModel(resolved.apiKey, resolved.precisionMode);
      if (discovered && !candidates.includes(discovered)) {
        geminiData = await callGeminiModel(resolved.apiKey, discovered, contents, resolved.precisionMode);
        usedModel = discovered;
      }
    }

    if (!geminiData) {
      return Response.json(
        {
          aiAvailable: false,
          code: 'GEMINI_ERROR',
          error: lastErr?.message || 'Gemini AI Vision request failed.'
        },
        { status: 502 }
      );
    }

    // Cache working model slug so subsequent scans hit it directly on attempt #1
    if (usedModel && usedModel !== cachedWorkingModel) {
      setCachedWorkingModel(resolved.precisionMode, usedModel);
    }

    const parts = geminiData?.candidates?.[0]?.content?.parts || [];
    const textPart = parts.find(p => typeof p.text === 'string' && !p.thought) || parts[0];
    const rawText = textPart?.text || '{}';
    const parsed = JSON.parse(rawText);

    const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(parsed.date || '') ? parsed.date : todayISO;
    const safeDueDate = /^\d{4}-\d{2}-\d{2}$/.test(parsed.dueDate || '') ? parsed.dueDate : '';
    const safeCat = ALLOWED_CATEGORIES.includes(parsed.category) ? parsed.category : 'other';
    const safeCur = ALLOWED_CURRENCIES.includes((parsed.currency || '').toUpperCase())
      ? parsed.currency.toUpperCase()
      : defaultCurrency;

    const noteParts = [];
    if (parsed.invoiceNumber && String(parsed.invoiceNumber).trim()) {
      noteParts.push(`Bill #${String(parsed.invoiceNumber).trim()}`);
    }
    if (parsed.itemsSummary && String(parsed.itemsSummary).trim()) {
      noteParts.push(String(parsed.itemsSummary).trim());
    }

    const safeFirm = normalizeFirmName(parsed.billedFirmName, existingFirms);
    const durationMs = Date.now() - startedAt;

    return Response.json({
      aiAvailable: true,
      engine: usedModel,
      durationMs,
      extracted: {
        vendor: String(parsed.sellerVendorName || '').trim() || 'Bill Receipt',
        firm: safeFirm,
        date: safeDate,
        dueDate: safeDueDate,
        amount: Math.max(0, Number(parsed.finalTotalAmount) || 0),
        currency: safeCur,
        category: safeCat,
        notes: noteParts.join(' · ')
      }
    });
  } catch (err) {
    console.error('POST /api/extract error:', err);
    return Response.json(
      {
        aiAvailable: false,
        code: 'EXTRACT_EXCEPTION',
        error: err.message || 'Extraction error'
      },
      { status: 500 }
    );
  }
}
