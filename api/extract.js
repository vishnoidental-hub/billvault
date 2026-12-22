// POST /api/extract — Extracts structured bill details (vendor, date, amount, currency, category, notes)
// Uses Gemini 2.5 Flash Vision when GEMINI_API_KEY is configured in Vercel Environment Variables.
import { verifyPin } from './_drive.js';

const GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent';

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

export async function POST(request) {
  try {
    const pin = verifyPin(request);
    if (!pin.ok) return pin.response;

    const apiKey = (process.env.GEMINI_API_KEY || process.env.GOOGLE_AI_API_KEY || '').trim();
    if (!apiKey) {
      return Response.json(
        {
          aiAvailable: false,
          code: 'NO_GEMINI_KEY',
          error: 'GEMINI_API_KEY is not configured; falling back to built-in browser OCR.'
        },
        { status: 200 }
      );
    }

    const form = await request.formData();
    const file = form.get('file');
    const defaultCurrency = String(form.get('defaultCurrency') || 'INR').toUpperCase();
    const todayISO = String(form.get('todayISO') || new Date().toISOString().slice(0, 10));

    if (!file || typeof file === 'string') {
      return Response.json({ error: 'Missing bill file.' }, { status: 400 });
    }

    const mimeType = file.type || 'image/jpeg';
    const arrayBuf = await file.arrayBuffer();
    const base64Data = Buffer.from(arrayBuf).toString('base64');

    const prompt = `You are an expert receipt and invoice data extractor. Analyze this bill image/PDF carefully and extract its details.

Rules:
1. "vendor": Merchant, store, hospital, clinic, utility board, or company name on the bill. Keep it clean and concise (e.g. "Apollo Pharmacy", "FreshMart", "UPPCL Electricity"). If unclear, use "Bill Receipt".
2. "date": Bill/invoice date formatted strictly as YYYY-MM-DD. Note that in India dates are commonly DD/MM/YYYY or DD-MM-YY (e.g. 22/12/2026 -> 2026-12-22). If no date is visible on the bill, return "${todayISO}".
3. "amount": Final total payable / grand total / paid amount as a number (e.g. 1450.50). Do NOT sum subtotals with total; pick the final total. If unreadable, return 0.
4. "currency": 3-letter ISO code from [${ALLOWED_CURRENCIES.join(', ')}]. Recognize ₹, Rs, Rs., INR as "INR". Default to "${defaultCurrency}" if no currency symbol is shown.
5. "category": Pick the single best match from [${ALLOWED_CATEGORIES.join(', ')}]:
   - medical: hospitals, dental, clinics, pharmacies, labs, medicines, medical supplies
   - groceries: supermarkets, kirana, vegetables, dairy, daily provisions
   - utilities: electricity, water, gas cylinder, piped gas, municipal
   - dining: restaurants, cafes, bakeries, food delivery, snacks
   - travel: petrol/diesel fuel pumps, flights, trains, cabs, tolls, parking
   - housing: rent, maintenance, repairs, hardware, plumbing
   - shopping: clothing, electronics, appliances, general retail, Amazon/Flipkart
   - office: stationery, printing, dental/clinic equipment, B2B supplies, courier, professional services
   - subscriptions: internet/broadband, mobile recharge, software, OTT
   - other: anything else
6. "notes": Brief summary (max 110 chars) including Invoice/Bill No (if visible) and 1-3 key items purchased.`;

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
        temperature: 0.1,
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            vendor: { type: 'STRING' },
            date: { type: 'STRING' },
            amount: { type: 'NUMBER' },
            currency: { type: 'STRING' },
            category: { type: 'STRING' },
            notes: { type: 'STRING' }
          },
          required: ['vendor', 'date', 'amount', 'currency', 'category', 'notes']
        }
      }
    };

    const geminiRes = await fetch(GEMINI_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify(payload)
    });

    if (!geminiRes.ok) {
      const errTxt = await geminiRes.text();
      console.error('Gemini API error:', geminiRes.status, errTxt);
      return Response.json(
        {
          aiAvailable: false,
          code: 'GEMINI_ERROR',
          error: 'AI Vision request failed; falling back to browser OCR.'
        },
        { status: 200 }
      );
    }

    const geminiData = await geminiRes.json();
    const rawText = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
    const parsed = JSON.parse(rawText);

    const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(parsed.date || '') ? parsed.date : todayISO;
    const safeCat = ALLOWED_CATEGORIES.includes(parsed.category) ? parsed.category : 'other';
    const safeCur = ALLOWED_CURRENCIES.includes((parsed.currency || '').toUpperCase())
      ? parsed.currency.toUpperCase()
      : defaultCurrency;

    return Response.json({
      aiAvailable: true,
      engine: 'gemini-2.5-flash',
      extracted: {
        vendor: String(parsed.vendor || '').trim() || 'Bill Receipt',
        date: safeDate,
        amount: Math.max(0, Number(parsed.amount) || 0),
        currency: safeCur,
        category: safeCat,
        notes: String(parsed.notes || '').trim()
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
      { status: 200 }
    );
  }
}
