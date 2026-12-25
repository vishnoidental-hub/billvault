// Shared Authentication, Session Signing & Role-Based Access Control (RBAC)
// Roles:
//   - 'admin': Full access — view, add, edit, mark paid, delete bills, configure Drive/AI, manage users
//   - 'user':  Strictly view-only — view/search/filter bills, preview/download receipts, CSV export, push alerts
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { metric } from '@vercel/functions';
import { getEnvConfig, getAccessToken, loadUsersConfig } from './_drive.js';

const scryptAsync = promisify(crypto.scrypt);

export const SESSION_COOKIE_NAME = 'billvault_session';
const SESSION_TTL_SEC = 30 * 24 * 60 * 60; // 30 days
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

// Dummy scrypt hash used to equalize login timing when username is not found
const DUMMY_PASSWORD_HASH =
  'scrypt$16384$8$1$0123456789abcdef0123456789abcdef$' + '0'.repeat(128);

// In-memory L1 brute-force protection (per IP + username)
const LOGIN_ATTEMPTS = new Map(); // key -> { count, resetAt }
const MAX_LOGIN_FAILURES = 10;
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;

let _cachedSessionKey = null;

function getSessionSecretKey() {
  if (_cachedSessionKey) return _cachedSessionKey;
  const seed = [
    process.env.SESSION_SECRET || '',
    process.env.GOOGLE_CLIENT_SECRET || '',
    process.env.GOOGLE_REFRESH_TOKEN || '',
    process.env.GOOGLE_CLIENT_ID || '',
    'billvault-rbac-session-v1'
  ].join('|');
  _cachedSessionKey = crypto.createHash('sha256').update(seed).digest();
  return _cachedSessionKey;
}

export function normalizeUsername(raw) {
  return String(raw ?? '').trim().toLowerCase();
}

export function validateUsername(raw) {
  const u = normalizeUsername(raw);
  if (!/^[a-z0-9][a-z0-9._-]{1,31}$/.test(u)) {
    return {
      ok: false,
      error: 'Username must be 2–32 characters (letters, numbers, dots, hyphens, or underscores).'
    };
  }
  return { ok: true, value: u };
}

export function validatePassword(raw) {
  const p = String(raw ?? '');
  if (p.length < 4 || p.length > 128) {
    return { ok: false, error: 'Password must be between 4 and 128 characters.' };
  }
  return { ok: true, value: p };
}

export function normalizeDisplayName(raw, fallback = '') {
  const cleaned = String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 64);
  return cleaned || fallback || 'User';
}

export function normalizeRole(raw) {
  return String(raw ?? '').trim().toLowerCase() === 'admin' ? 'admin' : 'user';
}

export function sanitizeUser(u) {
  if (!u) return null;
  return {
    id: u.id,
    username: u.username,
    displayName: u.displayName || u.username,
    role: u.role === 'admin' ? 'admin' : 'user',
    active: u.active !== false,
    createdAt: u.createdAt || null,
    updatedAt: u.updatedAt || null,
    lastLoginAt: u.lastLoginAt || null
  };
}

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scryptAsync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt}$${Buffer.from(derived).toString('hex')}`;
}

export async function verifyPassword(password, storedHash) {
  const target = typeof storedHash === 'string' && storedHash.startsWith('scrypt$')
    ? storedHash
    : DUMMY_PASSWORD_HASH;
  const parts = target.split('$');
  if (parts.length !== 6) return false;

  const N = Number(parts[1]) || SCRYPT_N;
  const r = Number(parts[2]) || SCRYPT_R;
  const p = Number(parts[3]) || SCRYPT_P;
  const salt = parts[4];
  const expectedHex = parts[5];

  try {
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    const derived = await scryptAsync(String(password ?? ''), salt, expectedBuf.length, { N, r, p });
    const actualBuf = Buffer.from(derived);
    if (actualBuf.length !== expectedBuf.length) return false;
    return typeof storedHash === 'string' && storedHash.startsWith('scrypt$')
      ? crypto.timingSafeEqual(actualBuf, expectedBuf)
      : false;
  } catch {
    return false;
  }
}

function base64UrlEncode(buf) {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function base64UrlDecode(str) {
  const padLen = (4 - (str.length % 4)) % 4;
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen);
  return Buffer.from(b64, 'base64');
}

export function createSessionToken(user) {
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = {
    uid: user.id,
    u: user.username,
    r: user.role === 'admin' ? 'admin' : 'user',
    tv: Number(user.tokenVersion || 1),
    iat: nowSec,
    exp: nowSec + SESSION_TTL_SEC
  };
  const payloadB64 = base64UrlEncode(JSON.stringify(payload));
  const sig = crypto
    .createHmac('sha256', getSessionSecretKey())
    .update(payloadB64)
    .digest();
  return `${payloadB64}.${base64UrlEncode(sig)}`;
}

export function verifySessionToken(tokenStr) {
  if (!tokenStr || typeof tokenStr !== 'string') return null;
  const dotIdx = tokenStr.indexOf('.');
  if (dotIdx <= 0) return null;
  const payloadB64 = tokenStr.slice(0, dotIdx);
  const sigB64 = tokenStr.slice(dotIdx + 1);
  if (!payloadB64 || !sigB64 || sigB64.includes('.')) return null;

  try {
    const expectedSig = crypto
      .createHmac('sha256', getSessionSecretKey())
      .update(payloadB64)
      .digest();
    const actualSig = base64UrlDecode(sigB64);
    if (actualSig.length !== expectedSig.length || !crypto.timingSafeEqual(actualSig, expectedSig)) {
      return null;
    }
    const payload = JSON.parse(base64UrlDecode(payloadB64).toString('utf8'));
    if (!payload || !payload.uid || !payload.exp) return null;
    if (Math.floor(Date.now() / 1000) >= Number(payload.exp)) return null;
    return payload;
  } catch {
    return null;
  }
}

export function getCookieValue(request, name = SESSION_COOKIE_NAME) {
  const raw = request.headers.get('cookie') || '';
  if (!raw) return '';
  const pairs = raw.split(';');
  for (const part of pairs) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    if (key === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return part.slice(eq + 1).trim();
      }
    }
  }
  return '';
}

function isSecureRequest(request) {
  if (process.env.VERCEL === '1') return true;
  const proto = (request.headers.get('x-forwarded-proto') || '').toLowerCase();
  if (proto === 'https') return true;
  try {
    return new URL(request.url).protocol === 'https:';
  } catch {
    return false;
  }
}

export function buildSessionCookieHeader(token, request) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${SESSION_TTL_SEC}`
  ];
  if (isSecureRequest(request)) parts.push('Secure');
  return parts.join('; ');
}

export function buildClearCookieHeader(request) {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0'
  ];
  if (isSecureRequest(request)) parts.push('Secure');
  return parts.join('; ');
}

function getClientKey(request, username) {
  const forwarded = (request.headers.get('x-forwarded-for') || '').split(',')[0].trim();
  const realIp = (request.headers.get('x-real-ip') || '').trim();
  const ip = forwarded || realIp || 'local';
  return `${ip}:${normalizeUsername(username)}`;
}

export function checkLoginRateLimit(request, username) {
  const key = getClientKey(request, username);
  const rec = LOGIN_ATTEMPTS.get(key);
  if (!rec) return { allowed: true };
  if (Date.now() >= rec.resetAt) {
    LOGIN_ATTEMPTS.delete(key);
    return { allowed: true };
  }
  if (rec.count >= MAX_LOGIN_FAILURES) {
    const retryAfterSec = Math.max(1, Math.ceil((rec.resetAt - Date.now()) / 1000));
    return { allowed: false, retryAfterSec };
  }
  return { allowed: true };
}

export function recordLoginFailure(request, username) {
  const key = getClientKey(request, username);
  const now = Date.now();
  const rec = LOGIN_ATTEMPTS.get(key);
  if (!rec || now >= rec.resetAt) {
    LOGIN_ATTEMPTS.set(key, { count: 1, resetAt: now + LOGIN_LOCKOUT_MS });
  } else {
    rec.count += 1;
  }
  if (LOGIN_ATTEMPTS.size > 2000) {
    for (const [k, v] of LOGIN_ATTEMPTS) {
      if (now >= v.resetAt) LOGIN_ATTEMPTS.delete(k);
    }
  }
}

export function clearLoginFailures(request, username) {
  LOGIN_ATTEMPTS.delete(getClientKey(request, username));
}

/**
 * Resolves full authentication & setup context against Google Drive's billvault-users.json
 */
export async function resolveAuthContext(request, { bypassUsersCache = false } = {}) {
  const cfg = getEnvConfig();
  if (!cfg.isConfigured) {
    return {
      configured: false,
      needsSetup: false,
      authenticated: false,
      user: null,
      rawUser: null,
      users: [],
      usersFileId: null,
      token: null,
      cfg,
      cookieInvalid: false
    };
  }

  const token = await getAccessToken();
  const usersConf = await loadUsersConfig(token, cfg.rootFolderName, { bypassCache: bypassUsersCache });
  const users = Array.isArray(usersConf?.users) ? usersConf.users : [];
  const hasActiveAdmin = users.some(u => u.role === 'admin' && u.active !== false);

  if (users.length === 0 || !hasActiveAdmin) {
    return {
      configured: true,
      needsSetup: true,
      authenticated: false,
      user: null,
      rawUser: null,
      users,
      usersFileId: usersConf?._fileId || null,
      token,
      cfg,
      cookieInvalid: Boolean(getCookieValue(request))
    };
  }

  const rawCookie = getCookieValue(request);
  if (!rawCookie) {
    return {
      configured: true,
      needsSetup: false,
      authenticated: false,
      user: null,
      rawUser: null,
      users,
      usersFileId: usersConf?._fileId || null,
      token,
      cfg,
      cookieInvalid: false
    };
  }

  const payload = verifySessionToken(rawCookie);
  if (!payload) {
    return {
      configured: true,
      needsSetup: false,
      authenticated: false,
      user: null,
      rawUser: null,
      users,
      usersFileId: usersConf?._fileId || null,
      token,
      cfg,
      cookieInvalid: true
    };
  }

  const matched = users.find(u => u.id === payload.uid);
  const valid = Boolean(
    matched &&
    matched.active !== false &&
    Number(matched.tokenVersion || 1) === Number(payload.tv || 1)
  );

  if (!valid) {
    return {
      configured: true,
      needsSetup: false,
      authenticated: false,
      user: null,
      rawUser: null,
      users,
      usersFileId: usersConf?._fileId || null,
      token,
      cfg,
      cookieInvalid: true
    };
  }

  return {
    configured: true,
    needsSetup: false,
    authenticated: true,
    user: sanitizeUser(matched),
    rawUser: matched,
    users,
    usersFileId: usersConf?._fileId || null,
    token,
    cfg,
    cookieInvalid: false
  };
}

/**
 * Enforces authentication and optional role ('admin' | null) on any API route.
 */
export async function requireAuth(request, { role = null, bypassUsersCache = false } = {}) {
  const ctx = await resolveAuthContext(request, { bypassUsersCache });

  if (!ctx.configured) {
    return {
      ok: false,
      ctx,
      response: Response.json(
        { error: 'Global Google Drive is not configured.', code: 'NOT_CONFIGURED' },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      )
    };
  }

  if (ctx.needsSetup) {
    const headers = new Headers({ 'Cache-Control': 'no-store' });
    if (ctx.cookieInvalid) headers.set('Set-Cookie', buildClearCookieHeader(request));
    return {
      ok: false,
      ctx,
      response: Response.json(
        {
          error: 'Create the first Admin account to activate BillVault.',
          code: 'SETUP_REQUIRED',
          needsSetup: true,
          pinRequiredForSetup: Boolean(ctx.cfg.appPin)
        },
        { status: 401, headers }
      )
    };
  }

  if (!ctx.authenticated || !ctx.user) {
    const headers = new Headers({ 'Cache-Control': 'no-store' });
    if (ctx.cookieInvalid) headers.set('Set-Cookie', buildClearCookieHeader(request));
    return {
      ok: false,
      ctx,
      response: Response.json(
        {
          error: 'Please sign in to access BillVault.',
          code: 'AUTH_REQUIRED',
          needsSetup: false
        },
        { status: 401, headers }
      )
    };
  }

  if (role === 'admin' && ctx.user.role !== 'admin') {
    metric('auth.forbidden', 1, { required_role: 'admin', actual_role: ctx.user.role });
    return {
      ok: false,
      ctx,
      response: Response.json(
        {
          error: 'Admin permission required. View-only users can only view bills.',
          code: 'ADMIN_REQUIRED'
        },
        { status: 403, headers: { 'Cache-Control': 'no-store' } }
      )
    };
  }

  return {
    ok: true,
    user: ctx.user,
    rawUser: ctx.rawUser,
    users: ctx.users,
    usersFileId: ctx.usersFileId,
    token: ctx.token,
    cfg: ctx.cfg
  };
}
