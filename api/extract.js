// POST /api/extract — High-Precision AI Vision Bill & Invoice Extractor
// Uses Gemini 3.8 Flash / Gemini 3.1 Pro with accounting chain-of-verification schema.
import {
  getEnvConfig,
  verifyPin,
  getAccessToken,
  resolveGeminiConfig,
  normalizeFirmName
} from './_drive.js';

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

function getCandidateModels(precisionMode, verifiedModel) {
  const proFirst = [
    'gemini-3.1-pro-preview',
    'gemini-3.8-flash',
    'gemini-3.6-flash',
    'gemini-3-flash-preview'
  ];
  const flashFirst = [
    'gemini-3.8-flash',
    'gemini-3.1-pro-preview',
    'gemini-3.6-flash',
    'gemini-3-flash-preview'
  ];
  const base = precisionMode === 'pro' ? proFirst : flashFirst;
  if (verifiedModel && !base.includes(verifiedModel)) {
    return [verifiedModel, ...base];
  }
  if (verifiedModel && precisionMode !== 'pro') {
    return [verifiedModel, ...base.filter(m => m !== verifiedModel)];
  }
  return base;
}

async function discoverFallbackModel(apiKey) {
  try {
    const res = await fetch(`${GEMINI_BASE}/models`, {
      headers: { 'x-goog-api-key': apiKey }
    });
    if (!res.ok) return null;
    const data = await res.json();
    const models = (data.models || [])
      .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => String(m.name || '').replace(/^models\//, ''))
      .filter(name => name.startsWith('gemini-') && !name.includes('tts') && !name.includes('embedding') && !name.includes('image'));
    // Prefer newest version numbers first
    models.sort((a, b) => b.localeCompare(a));
    return models[0] || null;
  } catch {
    return null;
  }
}

async function callGeminiModel(apiKey, modelId, payload) {
  const res = await fetch(`${GEMINI_BASE}/models/${encodeURIComponent(modelId)}:generateContent`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey
    },
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    const errText = await res.text();
    const err = new Error(`Gemini (${modelId}) HTTP ${res.status}: ${errText}`);
    err.status = res.status;
    throw err;
  }
  return await res.json();
}

export async function POST(request) {
  try {
    const pin = verifyPin(request);
    if (!pin.ok) return pin.response;

    const cfg = getEnvConfig();
    const resolved = await resolveGeminiConfig(
      cfg.isConfigured ? () => getAccessToken() : null,
      cfg.rootFolderName
    );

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

    const form = await request.formData();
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
    const arrayBuf = await file.arrayBuffer();
    const base64Data = Buffer.from(arrayBuf).toString('base64');

    const prompt = `You are a meticulous senior Indian & international Chartered Accountant extracting exact data from a bill, tax invoice, pharmacy slip, dental/medical supplier bill, utility bill, or handwritten receipt.

Examine every corner of the image/PDF carefully and verify each field before answering:

1. VENDOR / SELLER vs BILLED FIRM / BUYER (CRITICAL):
   - Identify TWO distinct parties on the bill:
     a) "sellerVendorName" = The VENDOR / SUPPLIER / MERCHANT who issued/sold the bill (top letterhead, logo, seller GSTIN, or bottom "For <Supplier>" stamp). NEVER put the buyer firm here!
     b) "billedFirmName" = The BILLED FIRM / BUYER / CUSTOMER / ENTITY to whom the bill is issued ("Bill To", "Billed To", "Buyer", "Customer", "Consignee", "Party Name", "M/s", e.g. "Vishnoi Hospital", "Vishnoi Dental", etc.).
   - Rules for "billedFirmName":
     * Strip prefixes like "M/s", "M/s.", "Messrs", "Bill To:", "To," and strip street addresses/GSTINs — return ONLY the clean organization/person name in Title Case (e.g. "Vishnoi Hospital").
     * Existing firms already in this vault: ${existingFirms.length > 0 ? JSON.stringify(existingFirms) : '[]'}. If the billed firm on the document refers to the SAME entity as one of those existing firms (even if abbreviated or uppercase like "VISHNOI HOSP." vs "Vishnoi Hospital"), return the EXACT existing firm name so it groups cleanly into that folder!
     * If it is a brand-new billed firm not in that list, return its clean Title Case name so a new firm folder is auto-created.
     * If NO buyer / billed-to firm or customer name is written anywhere on the receipt (e.g. a generic walk-in cash slip), return "General".

2. BILL DATE (CRITICAL — INDIAN DD/MM/YYYY CONVENTION):
   - Locate the "Invoice Date", "Bill Date", or "Date" of purchase (DO NOT confuse with Mfg Date, Exp Date, Due Date, or Birth Date).
   - Record the exact printed string in "rawDatePrinted".
   - Convert it strictly to YYYY-MM-DD in "date":
     * In India, numeric dates like 05/12/2026 or 5-12-26 ALWAYS mean DD/MM/YYYY (5th December 2026 -> 2026-12-05), NOT MM/DD/YYYY (unless day > 12 proves MM/DD/YYYY, e.g. 12/25/2026).
     * Handle 2-digit years accurately (e.g. 22-12-26 -> 2026-12-22).
     * Only if NO bill date is printed anywhere on the document, use "${todayISO}".

3. DUE DATE — PRINTED OR HANDWRITTEN (CRITICAL):
   - Carefully inspect the ENTIRE document (top, margins, header, footer, stamps, and pen/marker ink notes) for a Payment Due Date — it may be PRINTED or HANDWRITTEN!
   - Look for:
     * Printed labels: "Due Date", "Payment Due", "Pay By", "Pay Before", "Due On", "Last Date" (common on supplier invoices, electricity, water, broadband, credit bills).
     * Handwritten annotations in pen/marker: e.g. handwritten "Due 15/1/27", "Due: 10-01-2027", "D.D. 05/01", "Pay 25/12", or a second handwritten future date written in ink on the bill.
     * Credit terms: if explicit credit days are printed or handwritten (e.g. "Credit: 30 days", "Net 15 Days") and no calendar due date is written, compute Bill Date + those days.
   - Record what you saw in "rawDueDateFound" (or "" if none).
   - Convert strictly using Indian DD/MM/YYYY convention into YYYY-MM-DD in "dueDate" (if a handwritten due date omits the year like "15/01" on a Dec 2026 bill, infer the logical upcoming year "2027-01-15").
   - IMPORTANT: Do NOT confuse medicine/product Expiry Date ("Exp 12/2028" inside an item table) with Bill Payment Due Date! If there is NO due date or credit term on the bill, set "dueDate" to "" (empty string).

4. FINAL TOTAL AMOUNT (CRITICAL — DO NOT PICK SUBTOTALS OR TAXES):
   - Read all amount rows carefully: taxable subtotal, CGST/SGST/IGST/VAT, discount, shipping, round-off, and the FINAL payable total ("Grand Total", "Net Amount", "Net Payable", "Total Amount", "Bill Amount", "Total", or final handwritten total with "/-", e.g. "1,450/-").
   - Handle Indian lakh/thousand comma grouping accurately (e.g. "1,25,400.00" = 125400).
   - Do NOT pick Cash Tendered, Change Returned, HSN codes, quantities, phone numbers, pin codes, or single line items when a total exists.
   - Put the exact final payable amount as a number in "finalTotalAmount".

5. CURRENCY:
   - Choose from [${ALLOWED_CURRENCIES.join(', ')}]. Recognize ₹, Rs, Rs., INR, "/-" as "INR". Default to "${defaultCurrency}" if no symbol is shown.

6. CATEGORY:
   - Pick the single best category from [${ALLOWED_CATEGORIES.join(', ')}]:
     * medical: dental/medical suppliers, medicines, pharmacies, lab tests, surgical/clinic consumables, health
     * office: clinic/office equipment, stationery, printing, courier, professional/B2B services
     * utilities: electricity, water, LPG/gas, municipal
     * groceries: supermarkets, kirana, milk/dairy, vegetables, tea/pantry staples
     * dining: restaurants, cafes, sweets/bakery, food delivery, staff refreshments
     * travel: petrol/diesel fuel pumps, cabs, trains, flights, tolls, vehicle servicing
     * housing: rent, building maintenance, electrical/plumbing/hardware repairs
     * subscriptions: broadband/internet, mobile bills, software, OTT
     * shopping: electronics, appliances, clothing, general retail
     * other: anything else

7. INVOICE NUMBER & ITEMS SUMMARY:
   - Extract "invoiceNumber" if visible (e.g. "INV-2048"), otherwise "".
   - Summarize 1-4 main items/services in "itemsSummary" concisely (max 90 chars).`;

    const payload = {
      contents: [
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
      ],
      generationConfig: {
        temperature: 0.0,
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            verificationSteps: { type: 'STRING' },
            sellerVendorName: { type: 'STRING' },
            billedFirmName: { type: 'STRING' },
            rawDatePrinted: { type: 'STRING' },
            date: { type: 'STRING' },
            rawDueDateFound: { type: 'STRING' },
            dueDate: { type: 'STRING' },
            subtotalAmount: { type: 'NUMBER' },
            taxAmount: { type: 'NUMBER' },
            finalTotalAmount: { type: 'NUMBER' },
            currency: { type: 'STRING' },
            category: { type: 'STRING' },
            invoiceNumber: { type: 'STRING' },
            itemsSummary: { type: 'STRING' }
          },
          required: [
            'verificationSteps',
            'sellerVendorName',
            'billedFirmName',
            'rawDatePrinted',
            'date',
            'rawDueDateFound',
            'dueDate',
            'finalTotalAmount',
            'currency',
            'category',
            'invoiceNumber',
            'itemsSummary'
          ]
        }
      }
    };

    const candidates = getCandidateModels(resolved.precisionMode, resolved.verifiedModel);
    let geminiData = null;
    let usedModel = null;
    let lastErr = null;

    for (const modelId of candidates) {
      try {
        geminiData = await callGeminiModel(resolved.apiKey, modelId, payload);
        usedModel = modelId;
        break;
      } catch (err) {
        lastErr = err;
        console.error(`Model ${modelId} failed:`, err.message);
        // Stop immediately on invalid API key (400 API_KEY_INVALID / 403)
        if (err.status === 403 || (err.status === 400 && /API_KEY_INVALID|API key not valid/i.test(err.message))) {
          break;
        }
      }
    }

    // Dynamic model discovery fallback if all candidate slugs rotated
    if (!geminiData && lastErr && lastErr.status === 404) {
      const discovered = await discoverFallbackModel(resolved.apiKey);
      if (discovered && !candidates.includes(discovered)) {
        geminiData = await callGeminiModel(resolved.apiKey, discovered, payload);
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

    const rawText = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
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

    return Response.json({
      aiAvailable: true,
      engine: usedModel,
      extracted: {
        vendor: String(parsed.sellerVendorName || '').trim() || 'Bill Receipt',
        firm: safeFirm,
        date: safeDate,
        dueDate: safeDueDate,
        rawDatePrinted: String(parsed.rawDatePrinted || '').trim(),
        rawDueDateFound: String(parsed.rawDueDateFound || '').trim(),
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
