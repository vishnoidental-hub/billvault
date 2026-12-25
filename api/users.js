// GET, POST, PATCH, DELETE /api/users — Authentication (Setup, Login, Logout, Password) & Admin User Management
import crypto from 'node:crypto';
import { metric } from '@vercel/functions';
import {
  getEnvConfig,
  getAccessToken,
  loadUsersConfig,
  saveUsersConfig,
  safeWaitUntil
} from './_drive.js';
import {
  normalizeUsername,
  validateUsername,
  validatePassword,
  normalizeDisplayName,
  normalizeRole,
  sanitizeUser,
  hashPassword,
  verifyPassword,
  createSessionToken,
  buildSessionCookieHeader,
  buildClearCookieHeader,
  checkLoginRateLimit,
  recordLoginFailure,
  clearLoginFailures,
  resolveAuthContext,
  requireAuth
} from './_auth.js';

function noStoreJson(payload, { status = 200, cookieHeader = null } = {}) {
  const headers = new Headers({ 'Cache-Control': 'no-store' });
  if (cookieHeader) headers.set('Set-Cookie', cookieHeader);
  return Response.json(payload, { status, headers });
}

function countActiveAdmins(users) {
  return users.filter(u => u.role === 'admin' && u.active !== false).length;
}

function sortUsersForDisplay(users) {
  return [...users]
    .sort((a, b) => {
      if (a.role !== b.role) return a.role === 'admin' ? -1 : 1;
      return (a.username || '').localeCompare(b.username || '');
    })
    .map(sanitizeUser);
}

export async function GET(request) {
  try {
    const url = new URL(request.url);
    const mode = (url.searchParams.get('mode') || '').trim().toLowerCase();

    // Public session check: GET /api/users?mode=session
    if (mode === 'session') {
      const ctx = await resolveAuthContext(request);
      return noStoreJson(
        {
          configured: ctx.configured,
          hasClientCreds: Boolean(ctx.cfg?.hasClientCreds),
          missing: ctx.cfg?.missing || [],
          rootFolderName: ctx.cfg?.rootFolderName || 'Bills',
          needsSetup: ctx.needsSetup,
          authenticated: ctx.authenticated,
          user: ctx.user,
          pinRequiredForSetup: Boolean(ctx.cfg?.appPin)
        },
        { cookieHeader: ctx.cookieInvalid ? buildClearCookieHeader(request) : null }
      );
    }

    // Admin-only user directory: GET /api/users
    const auth = await requireAuth(request, { role: 'admin', bypassUsersCache: url.searchParams.get('refresh') === '1' });
    if (!auth.ok) return auth.response;

    return noStoreJson({
      users: sortUsersForDisplay(auth.users)
    });
  } catch (err) {
    console.error('GET /api/users error:', err);
    return noStoreJson({ error: err.message || 'Failed to load users.' }, { status: 500 });
  }
}

export async function POST(request) {
  const startedAt = performance.now();
  let action = 'create';
  try {
    const body = await request.json().catch(() => ({}));
    action = String(body?.action || 'create').trim().toLowerCase();

    // 1. LOGOUT (public)
    if (action === 'logout') {
      metric('auth.logout', 1, { outcome: 'success' });
      return noStoreJson({ ok: true }, { cookieHeader: buildClearCookieHeader(request) });
    }

    // 2. ONE-TIME FIRST ADMIN SETUP (public only while 0 active admins exist)
    if (action === 'setup') {
      const cfg = getEnvConfig();
      if (!cfg.isConfigured) {
        return noStoreJson({ error: 'Global Google Drive must be connected first.' }, { status: 503 });
      }

      if (cfg.appPin) {
        const providedPin = String(body?.setupPin || '').trim();
        if (providedPin !== cfg.appPin) {
          metric('auth.setup', 1, { outcome: 'invalid_pin' });
          return noStoreJson(
            { error: 'Invalid clinic setup passcode (APP_PIN).' },
            { status: 401 }
          );
        }
      }

      const token = await getAccessToken();
      const usersConf = await loadUsersConfig(token, cfg.rootFolderName, { bypassCache: true });
      const existingUsers = Array.isArray(usersConf?.users) ? usersConf.users : [];
      if (existingUsers.length > 0 && countActiveAdmins(existingUsers) > 0) {
        metric('auth.setup', 1, { outcome: 'already_configured' });
        return noStoreJson(
          { error: 'Admin account is already set up. Please sign in.' },
          { status: 403 }
        );
      }

      const uCheck = validateUsername(body?.username);
      if (!uCheck.ok) return noStoreJson({ error: uCheck.error }, { status: 400 });
      const pCheck = validatePassword(body?.password);
      if (!pCheck.ok) return noStoreJson({ error: pCheck.error }, { status: 400 });

      const displayName = normalizeDisplayName(body?.displayName, uCheck.value);
      const now = new Date().toISOString();
      const passwordHash = await hashPassword(pCheck.value);

      const adminUser = {
        id: crypto.randomUUID(),
        username: uCheck.value,
        displayName,
        role: 'admin',
        passwordHash,
        tokenVersion: 1,
        active: true,
        createdAt: now,
        updatedAt: now,
        lastLoginAt: now
      };

      const nextUsers = [adminUser, ...existingUsers.filter(u => u.username !== adminUser.username)];
      await saveUsersConfig(token, nextUsers, cfg.rootFolderName, usersConf?._fileId || null);

      const sessionToken = createSessionToken(adminUser);
      metric('auth.setup', 1, { outcome: 'success' });
      return noStoreJson(
        { ok: true, user: sanitizeUser(adminUser) },
        { status: 201, cookieHeader: buildSessionCookieHeader(sessionToken, request) }
      );
    }

    // 3. LOGIN (public)
    if (action === 'login') {
      const cfg = getEnvConfig();
      if (!cfg.isConfigured) {
        return noStoreJson({ error: 'Global Google Drive is not configured.' }, { status: 503 });
      }

      const username = normalizeUsername(body?.username);
      const password = String(body?.password ?? '');
      if (!username || !password) {
        return noStoreJson({ error: 'Please enter both username and password.' }, { status: 400 });
      }

      const rl = checkLoginRateLimit(request, username);
      if (!rl.allowed) {
        metric('auth.login', 1, { outcome: 'rate_limited' });
        return noStoreJson(
          { error: `Too many failed attempts. Try again in ${Math.ceil(rl.retryAfterSec / 60)} minute(s).` },
          { status: 429 }
        );
      }

      const token = await getAccessToken();
      const usersConf = await loadUsersConfig(token, cfg.rootFolderName);
      const users = Array.isArray(usersConf?.users) ? usersConf.users : [];

      if (users.length === 0 || countActiveAdmins(users) === 0) {
        return noStoreJson(
          {
            error: 'Create the first Admin account to get started.',
            code: 'SETUP_REQUIRED',
            needsSetup: true,
            pinRequiredForSetup: Boolean(cfg.appPin)
          },
          { status: 401 }
        );
      }

      const found = users.find(u => normalizeUsername(u.username) === username);
      const passwordOk = await verifyPassword(password, found?.passwordHash || null);

      if (!found || !passwordOk) {
        recordLoginFailure(request, username);
        await new Promise(r => setTimeout(r, 300));
        metric('auth.login', 1, { outcome: 'invalid_credentials' });
        return noStoreJson({ error: 'Invalid username or password.' }, { status: 401 });
      }

      if (found.active === false) {
        metric('auth.login', 1, { outcome: 'disabled' });
        return noStoreJson(
          { error: 'This account has been disabled by an Admin.' },
          { status: 403 }
        );
      }

      clearLoginFailures(request, username);
      const now = new Date().toISOString();
      const sessionToken = createSessionToken(found);

      // Update lastLoginAt in the background without adding login latency or clobbering concurrent user edits
      safeWaitUntil(
        (async () => {
          const fresh = await loadUsersConfig(token, cfg.rootFolderName, { bypassCache: true });
          const freshList = Array.isArray(fresh?.users) ? fresh.users : [];
          if (!freshList.some(u => u.id === found.id)) return;
          const updatedList = freshList.map(u => (u.id === found.id ? { ...u, lastLoginAt: now } : u));
          await saveUsersConfig(token, updatedList, cfg.rootFolderName, fresh?._fileId || null);
        })()
      );

      metric('auth.login', 1, { outcome: 'success', role: found.role });
      return noStoreJson(
        { ok: true, user: sanitizeUser({ ...found, lastLoginAt: now }) },
        { cookieHeader: buildSessionCookieHeader(sessionToken, request) }
      );
    }

    // 4. CHANGE OWN PASSWORD (any authenticated user: admin or user)
    if (action === 'change_password') {
      const auth = await requireAuth(request, { bypassUsersCache: true });
      if (!auth.ok) return auth.response;

      const currentPassword = String(body?.currentPassword ?? '');
      const newCheck = validatePassword(body?.newPassword);
      if (!currentPassword) {
        return noStoreJson({ error: 'Current password is required.' }, { status: 400 });
      }
      if (!newCheck.ok) {
        return noStoreJson({ error: newCheck.error }, { status: 400 });
      }

      const currentOk = await verifyPassword(currentPassword, auth.rawUser?.passwordHash);
      if (!currentOk) {
        metric('auth.password_change', 1, { outcome: 'wrong_current' });
        return noStoreJson({ error: 'Current password is incorrect.' }, { status: 400 });
      }

      const now = new Date().toISOString();
      const nextHash = await hashPassword(newCheck.value);
      const nextTokenVersion = Number(auth.rawUser.tokenVersion || 1) + 1;
      const updatedUser = {
        ...auth.rawUser,
        passwordHash: nextHash,
        tokenVersion: nextTokenVersion,
        updatedAt: now
      };

      const nextUsers = auth.users.map(u => (u.id === updatedUser.id ? updatedUser : u));
      await saveUsersConfig(auth.token, nextUsers, auth.cfg.rootFolderName, auth.usersFileId);

      const freshSession = createSessionToken(updatedUser);
      metric('auth.password_change', 1, { outcome: 'success', role: updatedUser.role });
      return noStoreJson(
        { ok: true, user: sanitizeUser(updatedUser) },
        { cookieHeader: buildSessionCookieHeader(freshSession, request) }
      );
    }

    // 5. ADMIN: CREATE NEW USER ACCOUNT
    if (action === 'create') {
      const auth = await requireAuth(request, { role: 'admin', bypassUsersCache: true });
      if (!auth.ok) return auth.response;

      const uCheck = validateUsername(body?.username);
      if (!uCheck.ok) return noStoreJson({ error: uCheck.error }, { status: 400 });
      const pCheck = validatePassword(body?.password);
      if (!pCheck.ok) return noStoreJson({ error: pCheck.error }, { status: 400 });

      const duplicate = auth.users.some(u => normalizeUsername(u.username) === uCheck.value);
      if (duplicate) {
        return noStoreJson(
          { error: `Username "${uCheck.value}" already exists.` },
          { status: 409 }
        );
      }

      const role = normalizeRole(body?.role);
      const displayName = normalizeDisplayName(body?.displayName, uCheck.value);
      const now = new Date().toISOString();
      const passwordHash = await hashPassword(pCheck.value);

      const newUser = {
        id: crypto.randomUUID(),
        username: uCheck.value,
        displayName,
        role,
        passwordHash,
        tokenVersion: 1,
        active: true,
        createdAt: now,
        updatedAt: now,
        lastLoginAt: null
      };

      const nextUsers = [...auth.users, newUser];
      await saveUsersConfig(auth.token, nextUsers, auth.cfg.rootFolderName, auth.usersFileId);

      metric('users.managed', 1, { action: 'create', role });
      return noStoreJson(
        { user: sanitizeUser(newUser), users: sortUsersForDisplay(nextUsers) },
        { status: 201 }
      );
    }

    return noStoreJson({ error: 'Unknown action.' }, { status: 400 });
  } catch (err) {
    console.error(`POST /api/users (${action}) error:`, err);
    return noStoreJson({ error: err.message || 'User request failed.' }, { status: 500 });
  } finally {
    metric('users.duration_ms', performance.now() - startedAt, { action });
  }
}

export async function PATCH(request) {
  const startedAt = performance.now();
  try {
    const auth = await requireAuth(request, { role: 'admin', bypassUsersCache: true });
    if (!auth.ok) return auth.response;

    const body = await request.json().catch(() => ({}));
    const id = String(body?.id || '').trim();
    if (!id) {
      return noStoreJson({ error: 'Missing user id.' }, { status: 400 });
    }

    const existing = auth.users.find(u => u.id === id);
    if (!existing) {
      return noStoreJson({ error: 'User not found.' }, { status: 404 });
    }

    const isSelf = existing.id === auth.user.id;
    const nextRole = body.role !== undefined ? normalizeRole(body.role) : existing.role;
    const nextActive = body.active !== undefined ? Boolean(body.active) : existing.active !== false;
    const nextDisplayName = body.displayName !== undefined
      ? normalizeDisplayName(body.displayName, existing.username)
      : existing.displayName;

    if (isSelf && (nextRole !== 'admin' || !nextActive)) {
      return noStoreJson(
        { error: 'You cannot demote or disable your own Admin account.' },
        { status: 400 }
      );
    }

    const activeAdminsAfter = auth.users.filter(u => {
      const r = u.id === id ? nextRole : u.role;
      const a = u.id === id ? nextActive : u.active !== false;
      return r === 'admin' && a;
    }).length;

    if (activeAdminsAfter < 1) {
      return noStoreJson(
        { error: 'At least one active Admin account must remain.' },
        { status: 400 }
      );
    }

    let nextPasswordHash = existing.passwordHash;
    let revokeSessions = nextRole !== existing.role || nextActive !== (existing.active !== false);

    if (body.password !== undefined && String(body.password) !== '') {
      const pCheck = validatePassword(body.password);
      if (!pCheck.ok) return noStoreJson({ error: pCheck.error }, { status: 400 });
      nextPasswordHash = await hashPassword(pCheck.value);
      revokeSessions = true;
    }

    const now = new Date().toISOString();
    const updatedUser = {
      ...existing,
      displayName: nextDisplayName,
      role: nextRole,
      active: nextActive,
      passwordHash: nextPasswordHash,
      tokenVersion: revokeSessions ? Number(existing.tokenVersion || 1) + 1 : Number(existing.tokenVersion || 1),
      updatedAt: now
    };

    const nextUsers = auth.users.map(u => (u.id === id ? updatedUser : u));
    await saveUsersConfig(auth.token, nextUsers, auth.cfg.rootFolderName, auth.usersFileId);

    metric('users.managed', 1, { action: 'update', role: nextRole });
    const cookieHeader = isSelf && revokeSessions
      ? buildSessionCookieHeader(createSessionToken(updatedUser), request)
      : null;

    return noStoreJson(
      { user: sanitizeUser(updatedUser), users: sortUsersForDisplay(nextUsers) },
      { cookieHeader }
    );
  } catch (err) {
    console.error('PATCH /api/users error:', err);
    return noStoreJson({ error: err.message || 'Failed to update user.' }, { status: 500 });
  } finally {
    metric('users.duration_ms', performance.now() - startedAt, { action: 'patch' });
  }
}

export async function DELETE(request) {
  const startedAt = performance.now();
  try {
    const auth = await requireAuth(request, { role: 'admin', bypassUsersCache: true });
    if (!auth.ok) return auth.response;

    const url = new URL(request.url);
    const id = (url.searchParams.get('id') || '').trim();
    if (!id) {
      return noStoreJson({ error: 'Missing user id.' }, { status: 400 });
    }

    const target = auth.users.find(u => u.id === id);
    if (!target) {
      return noStoreJson({ error: 'User not found.' }, { status: 404 });
    }

    if (target.id === auth.user.id) {
      return noStoreJson({ error: 'You cannot delete your own account.' }, { status: 400 });
    }

    const remaining = auth.users.filter(u => u.id !== id);
    if (countActiveAdmins(remaining) < 1) {
      return noStoreJson({ error: 'At least one active Admin account must remain.' }, { status: 400 });
    }

    await saveUsersConfig(auth.token, remaining, auth.cfg.rootFolderName, auth.usersFileId);
    metric('users.managed', 1, { action: 'delete', role: target.role });

    return noStoreJson({
      deletedId: id,
      users: sortUsersForDisplay(remaining)
    });
  } catch (err) {
    console.error('DELETE /api/users error:', err);
    return noStoreJson({ error: err.message || 'Failed to delete user.' }, { status: 500 });
  } finally {
    metric('users.duration_ms', performance.now() - startedAt, { action: 'delete' });
  }
}
