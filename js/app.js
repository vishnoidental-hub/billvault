// BillVault Main Application Controller — Global Auto-Connected Google Drive + Smart Bill Auto-Detect
import {
  CATEGORIES,
  CURRENCIES,
  MONTH_NAMES,
  loadSettings,
  saveSettings,
  getCategoryMeta,
  formatMoney,
  getDateFolderSegments,
  normalizeFirmName,
  getTodayISO,
  formatReadableDate,
  formatShortDate,
  formatFileSize
} from './config.js';
import { StorageManager } from './storage.js';
import { renderMonthlyChart, renderCategoryBreakdown } from './ui-charts.js';
import { scanBillFile } from './bill-scanner.js';

// ---------- State ----------
const state = {
  settings: loadSettings(),
  view: 'overview', // 'overview' | 'folders' | 'firms' | 'bills' | 'users' | 'settings'
  loading: true,
  syncing: false,
  scanning: false,
  usersLoading: false,
  usersLoaded: false,
  editingUser: null,
  selectedChartYear: String(new Date().getFullYear()),
  folderDateMode: 'bill', // 'bill' | 'due' | 'entered'
  folderSelection: { year: null, month: null, date: null },
  expandedYears: new Set([String(new Date().getFullYear())]),
  expandedMonths: new Set(),
  // Firm Explorer state (Firm -> Year -> Month -> Date)
  firmDateMode: 'bill', // 'bill' | 'due' | 'entered'
  firmSelection: { firm: null, year: null, month: null, date: null },
  expandedFirms: new Set(),
  expandedFirmYears: new Set(),
  expandedFirmMonths: new Set(),
  filters: {
    query: '',
    firm: 'all',
    category: 'all',
    dateBasis: 'bill', // 'bill' | 'due' | 'overdue' | 'entered'
    month: 'all',
    exactDate: '',
    sort: 'date-desc'
  },
  editingBill: null,
  pendingNewFiles: [],
  removedExistingFileIds: [],
  activePreviewUrls: [],
  deferredInstallPrompt: null,
  pushSubscribed: false,
  pushSubscriberCount: 0
};

const storage = new StorageManager(state.settings);
const billSearchHaystackCache = new WeakMap();

function getBillSearchHaystack(b) {
  let hay = billSearchHaystackCache.get(b);
  if (hay === undefined) {
    hay = [
      getBillFirm(b),
      b.vendor,
      b.notes,
      b.date,
      b.dueDate || '',
      getBillEnteredDate(b),
      b.folderPath,
      getCategoryMeta(b.category).label,
      ...(b.files || []).map(x => x.name + ' ' + (x.originalName || ''))
    ].join(' ').toLowerCase();
    billSearchHaystackCache.set(b, hay);
  }
  return hay;
}

// ---------- Helpers ----------
function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(message, type = 'info') {
  const container = document.getElementById('toastContainer');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(8px)';
    el.style.transition = 'opacity 0.2s, transform 0.2s';
    setTimeout(() => el.remove(), 220);
  }, 3600);
}

function isMobileDevice() {
  return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '') || window.matchMedia('(max-width: 820px)').matches;
}

function triggerOneTapQuickScan() {
  if (!storage.isAdmin()) {
    showToast('View-only accounts cannot add bills. Ask an Admin to upload bills.', 'info');
    return;
  }
  if (!storage.isDriveConnected()) {
    showToast('Finish the one-time global Google Drive setup first.', 'info');
    navigateTo('settings');
    return;
  }
  const inputId = isMobileDevice() ? 'quickScanCameraInput' : 'quickScanFileInput';
  document.getElementById(inputId)?.click();
}

function closeAllModals() {
  closeBillFormModal();
  closeBillDetailModal();
  closeUserEditModal();
  document.getElementById('urgentDueModal')?.classList.remove('open');
}

async function handleSignOut() {
  closeAllModals();
  await storage.logout();
  state.usersLoaded = false;
  state.usersLoading = false;
  state.view = 'overview';
  updateChrome();
  renderCurrentView();
  showToast('Signed out of BillVault.', 'info');
}

storage.onAuthExpired = () => {
  closeAllModals();
  state.usersLoaded = false;
  state.usersLoading = false;
  state.view = 'overview';
  updateChrome();
  renderCurrentView();
  showToast('Your session ended. Please sign in again.', 'info');
};

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme === 'dark' ? 'dark' : 'light');
  const btn = document.getElementById('themeToggleBtn');
  if (btn) {
    btn.title = theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
    btn.innerHTML = theme === 'dark'
      ? '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>'
      : '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';
  }
}

function revokePreviewUrls() {
  for (const url of state.activePreviewUrls) {
    try { URL.revokeObjectURL(url); } catch {}
  }
  state.activePreviewUrls = [];
}

function getAvailableYears(bills) {
  const years = new Set([String(new Date().getFullYear())]);
  for (const b of bills) {
    if (b.date && b.date.length >= 4) years.add(b.date.slice(0, 4));
  }
  return Array.from(years).sort((a, b) => b.localeCompare(a));
}

function getBillEnteredDate(bill) {
  return bill.enteredDate || (bill.createdAt ? String(bill.createdAt).slice(0, 10) : bill.date);
}

function getBillFirm(bill) {
  return normalizeFirmName(bill?.firm);
}

function getKnownFirms(bills = storage.bills) {
  const map = new Map();
  for (const b of bills) {
    const f = getBillFirm(b);
    map.set(f, (map.get(f) || 0) + 1);
  }
  return Array.from(map.entries())
    .sort((a, b) => {
      if (a[0] === 'General' && b[0] !== 'General') return 1;
      if (b[0] === 'General' && a[0] !== 'General') return -1;
      return b[1] - a[1] || a[0].localeCompare(b[0]);
    })
    .map(([name]) => name);
}

function getDueStatusInfo(dueDateStr, isPaid = false) {
  if (isPaid) {
    return {
      cls: 'paid',
      icon: '✅',
      sub: 'Paid',
      diffDays: null,
      formatted: dueDateStr ? formatReadableDate(dueDateStr) : 'Paid'
    };
  }
  if (!dueDateStr) return null;
  const todayStr = getTodayISO();
  const [ty, tm, td] = todayStr.split('-').map(Number);
  const [dy, dm, dd] = dueDateStr.split('-').map(Number);
  if (!dy || !dm || !dd) return null;
  const todayMs = new Date(ty, tm - 1, td).getTime();
  const dueMs = new Date(dy, dm - 1, dd).getTime();
  const diffDays = Math.round((dueMs - todayMs) / 86400000);

  if (diffDays < 0) {
    return {
      cls: 'overdue',
      icon: '🚨',
      sub: `${Math.abs(diffDays)}d OVERDUE`,
      diffDays,
      formatted: formatReadableDate(dueDateStr)
    };
  }
  if (diffDays === 0) {
    return {
      cls: 'overdue',
      icon: '🚨',
      sub: 'DUE TODAY!',
      diffDays: 0,
      formatted: formatReadableDate(dueDateStr)
    };
  }
  if (diffDays <= 5) {
    return {
      cls: 'soon',
      icon: '⚠️',
      sub: diffDays === 1 ? 'Due tomorrow' : `Due in ${diffDays}d`,
      diffDays,
      formatted: formatReadableDate(dueDateStr)
    };
  }
  return {
    cls: 'upcoming',
    icon: '📅',
    sub: '',
    diffDays,
    formatted: formatReadableDate(dueDateStr)
  };
}

function getActiveDueAlertBuckets(bills) {
  const overdue = [];
  const dueToday = [];
  const upcoming5Days = [];

  for (const b of bills) {
    if (!b.dueDate || b.paid) continue;
    const info = getDueStatusInfo(b.dueDate, false);
    if (!info || info.diffDays === null) continue;
    if (info.diffDays < 0) overdue.push({ bill: b, info });
    else if (info.diffDays === 0) dueToday.push({ bill: b, info });
    else if (info.diffDays >= 1 && info.diffDays <= 5) upcoming5Days.push({ bill: b, info });
  }

  overdue.sort((a, b) => a.bill.dueDate.localeCompare(b.bill.dueDate));
  upcoming5Days.sort((a, b) => a.bill.dueDate.localeCompare(b.bill.dueDate));
  return { overdue, dueToday, upcoming5Days };
}

/**
 * Synthesizes an attention-grabbing Web Audio chime for urgent due/upcoming alerts
 */
function playUrgentAlertChime(isCritical = true) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const notes = isCritical ? [880, 1174.66, 880, 1318.51] : [659.25, 880];
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = isCritical ? 'triangle' : 'sine';
      osc.frequency.value = freq;
      const start = ctx.currentTime + idx * 0.14;
      gain.gain.setValueAtTime(0.001, start);
      gain.gain.exponentialRampToValueAtTime(0.22, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, start + 0.13);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.14);
    });
  } catch {
    // Browser may block audio before first user gesture
  }
}

async function refreshLocalPushStatus() {
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      state.pushSubscribed = false;
      return;
    }
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    state.pushSubscribed = Boolean(sub && Notification.permission === 'granted');
  } catch {
    state.pushSubscribed = false;
  }
}

async function handleQuickMarkPaid(billId, paid = true) {
  if (!storage.isAdmin()) {
    showToast('Only Admins can change payment status.', 'info');
    return;
  }
  const target = storage.bills.find(b => b.id === billId);
  const prevPaid = target ? Boolean(target.paid) : !paid;
  const prevPaidAt = target ? target.paidAt : null;

  // Optimistic instant UI update (0ms perceived latency)
  if (target) {
    target.paid = Boolean(paid);
    target.paidAt = paid ? (target.paidAt || new Date().toISOString()) : null;
    updateChrome();
    renderGlobalAlertCenter();
    renderCurrentView();
    if (document.getElementById('urgentDueModal')?.classList.contains('open')) {
      renderUrgentDueModalIfNeeded(false, true);
    }
  }

  try {
    const updated = await storage.toggleBillPaid(billId, paid);
    updateChrome();
    renderGlobalAlertCenter();
    renderCurrentView();
    if (document.getElementById('urgentDueModal')?.classList.contains('open')) {
      renderUrgentDueModalIfNeeded(false, true);
    }
    showToast(paid ? `✅ Marked "${updated.vendor}" as Paid!` : `Marked "${updated.vendor}" as Unpaid.`, 'success');
  } catch (err) {
    // Roll back optimistic state on failure
    if (target) {
      target.paid = prevPaid;
      target.paidAt = prevPaidAt;
      updateChrome();
      renderGlobalAlertCenter();
      renderCurrentView();
      if (document.getElementById('urgentDueModal')?.classList.contains('open')) {
        renderUrgentDueModalIfNeeded(false, true);
      }
    }
    showToast(err.message || 'Could not update payment status.', 'error');
  }
}

function renderGlobalAlertCenter() {
  const container = document.getElementById('globalAlertContainer');
  if (!container) return;

  if (state.loading || !storage.isDriveConnected() || state.view === 'settings' || state.view === 'users') {
    container.innerHTML = '';
    return;
  }

  const currency = state.settings.currency || 'INR';
  const isAdmin = storage.isAdmin();
  const { overdue, dueToday, upcoming5Days } = getActiveDueAlertBuckets(storage.bills);
  const criticalItems = [...dueToday, ...overdue];

  const blocks = [];

  if ('Notification' in window && !state.pushSubscribed) {
    blocks.push(`
      <div class="push-optin-bar">
        <div style="font-size:13px;line-height:1.45;">
          <strong>🔔 Turn On Aggressive Due-Bill Notifications on This Device</strong>
          <span style="display:block;font-size:12px;opacity:0.9;">Get 12:00 PM alerts 5 days before due date + hourly alerts from 10 AM to EOD on due day (even when closed).</span>
        </div>
        <button class="btn btn-sm btn-primary" id="bannerEnablePushBtn" type="button">🔔 Enable Notifications</button>
      </div>
    `);
  }

  if (criticalItems.length > 0) {
    const critTotal = criticalItems.reduce((s, x) => s + (Number(x.bill.amount) || 0), 0);
    const headerTitle = dueToday.length > 0 && overdue.length > 0
      ? `${dueToday.length} DUE TODAY & ${overdue.length} OVERDUE`
      : (dueToday.length > 0
          ? `${dueToday.length} BILL${dueToday.length > 1 ? 'S' : ''} DUE TODAY — PAY IMMEDIATELY!`
          : `${overdue.length} OVERDUE UNPAID BILL${overdue.length > 1 ? 'S' : ''}!`);

    blocks.push(`
      <div class="aggressive-alert critical">
        <div class="aggressive-alert-header">
          <div class="aggressive-alert-title">
            <span class="siren-dot"></span>
            <span>🚨 URGENT: ${escapeHtml(headerTitle)}</span>
          </div>
          <div class="tabular" style="font-size:14.5px;font-weight:800;color:var(--danger);">
            Total Due Now: ${escapeHtml(formatMoney(critTotal, currency))}
          </div>
        </div>
        <div class="alert-bill-items">
          ${criticalItems.map(({ bill, info }) => `
            <div class="alert-bill-item">
              <div style="display:flex;align-items:center;gap:9px;flex-wrap:wrap;min-width:0;">
                <span class="urgent-tag red">${escapeHtml(info.sub)}</span>
                <strong style="font-size:14px;">${escapeHtml(bill.vendor)}</strong>
                <span class="firm-badge">🏢 ${escapeHtml(getBillFirm(bill))}</span>
                <span style="font-size:12px;color:var(--text-muted);">Due: ${escapeHtml(info.formatted)}</span>
              </div>
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <strong class="tabular" style="font-size:14.5px;color:var(--danger);">${escapeHtml(formatMoney(bill.amount, bill.currency || currency))}</strong>
                <button class="btn btn-sm" data-alert-view="${escapeHtml(bill.id)}" type="button">View</button>
                ${isAdmin ? `<button class="btn btn-sm btn-primary" data-alert-paid="${escapeHtml(bill.id)}" type="button">✅ Mark Paid</button>` : ''}
              </div>
            </div>
          `).join('')}
        </div>
      </div>
    `);
  }

  if (upcoming5Days.length > 0) {
    const upTotal = upcoming5Days.reduce((s, x) => s + (Number(x.bill.amount) || 0), 0);
    blocks.push(`
      <div class="aggressive-alert warning">
        <div class="aggressive-alert-header">
          <div class="aggressive-alert-title">
            <span>⚠️ ${upcoming5Days.length} UPCOMING BILL${upcoming5Days.length > 1 ? 'S' : ''} DUE WITHIN 5 DAYS</span>
          </div>
          <div class="tabular" style="font-size:14px;font-weight:800;color:var(--warn);">
            5-Day Total: ${escapeHtml(formatMoney(upTotal, currency))}
          </div>
        </div>
        <div class="alert-bill-items">
          ${upcoming5Days.map(({ bill, info }) => `
            <div class="alert-bill-item">
              <div style="display:flex;align-items:center;gap:9px;flex-wrap:wrap;min-width:0;">
                <span class="urgent-tag amber">${escapeHtml(info.sub)}</span>
                <strong style="font-size:13.5px;">${escapeHtml(bill.vendor)}</strong>
                <span class="firm-badge">🏢 ${escapeHtml(getBillFirm(bill))}</span>
                <span style="font-size:12px;color:var(--text-muted);">Due: ${escapeHtml(info.formatted)}</span>
              </div>
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <strong class="tabular" style="font-size:14px;">${escapeHtml(formatMoney(bill.amount, bill.currency || currency))}</strong>
                <button class="btn btn-sm" data-alert-view="${escapeHtml(bill.id)}" type="button">View</button>
                ${isAdmin ? `<button class="btn btn-sm" data-alert-paid="${escapeHtml(bill.id)}" type="button">✅ Mark Paid</button>` : ''}
              </div>
            </div>
          `).join('')}
        </div>
      </div>
    `);
  }

  container.innerHTML = blocks.length > 0 ? `<div class="alert-stack">${blocks.join('')}</div>` : '';

  container.querySelector('#bannerEnablePushBtn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = 'Enabling...';
    try {
      const res = await storage.subscribeDeviceToPush();
      state.pushSubscribed = true;
      state.pushSubscriberCount = res.subscriberCount;
      renderGlobalAlertCenter();
      showToast('🔔 Push alerts enabled! You will get 12 PM 5-day & hourly due-day notifications.', 'success');
    } catch (err) {
      showToast(err.message || 'Could not enable push notifications.', 'error');
      btn.disabled = false;
      btn.textContent = '🔔 Enable Notifications';
    }
  });

  container.querySelectorAll('[data-alert-view]').forEach(btn => {
    btn.addEventListener('click', () => {
      const bill = storage.bills.find(b => b.id === btn.getAttribute('data-alert-view'));
      if (bill) openBillDetailModal(bill);
    });
  });
  container.querySelectorAll('[data-alert-paid]').forEach(btn => {
    btn.addEventListener('click', () => handleQuickMarkPaid(btn.getAttribute('data-alert-paid'), true));
  });
}

function renderUrgentDueModalIfNeeded(playSound = true, refreshOnly = false) {
  const modal = document.getElementById('urgentDueModal');
  const body = document.getElementById('urgentModalBody');
  if (!modal || !body || !storage.isDriveConnected()) return;

  const { overdue, dueToday } = getActiveDueAlertBuckets(storage.bills);
  const criticalItems = [...dueToday, ...overdue];
  if (criticalItems.length === 0) {
    modal.classList.remove('open');
    return;
  }

  const currency = state.settings.currency || 'INR';
  const isAdmin = storage.isAdmin();
  const totalCrit = criticalItems.reduce((s, x) => s + (Number(x.bill.amount) || 0), 0);

  body.innerHTML = `
    <div style="margin-bottom:14px;font-size:14px;line-height:1.5;color:var(--text-secondary);">
      You have <strong>${criticalItems.length} unpaid bill${criticalItems.length > 1 ? 's' : ''}</strong> requiring immediate payment totaling
      <strong class="tabular" style="color:var(--danger);">${escapeHtml(formatMoney(totalCrit, currency))}</strong>.
      Hourly alerts remain active from <strong>10:00 AM to EOD</strong> until marked Paid:
    </div>
    <div class="alert-bill-items">
      ${criticalItems.map(({ bill, info }) => `
        <div class="alert-bill-item">
          <div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <span class="urgent-tag red">${escapeHtml(info.sub)}</span>
              <strong>${escapeHtml(bill.vendor)}</strong>
            </div>
            <div style="font-size:12px;color:var(--text-muted);margin-top:3px;">
              Due Date: ${escapeHtml(info.formatted)} · Bill Date: ${escapeHtml(formatReadableDate(bill.date))}
            </div>
          </div>
          <div style="display:flex;align-items:center;gap:8px;">
            <strong class="tabular" style="color:var(--danger);">${escapeHtml(formatMoney(bill.amount, bill.currency || currency))}</strong>
            ${isAdmin
              ? `<button class="btn btn-sm btn-primary" data-modal-paid="${escapeHtml(bill.id)}" type="button">✅ Mark Paid</button>`
              : `<button class="btn btn-sm" data-modal-view="${escapeHtml(bill.id)}" type="button">View</button>`}
          </div>
        </div>
      `).join('')}
    </div>
  `;

  body.querySelectorAll('[data-modal-paid]').forEach(btn => {
    btn.addEventListener('click', () => handleQuickMarkPaid(btn.getAttribute('data-modal-paid'), true));
  });
  body.querySelectorAll('[data-modal-view]').forEach(btn => {
    btn.addEventListener('click', () => {
      const bill = storage.bills.find(b => b.id === btn.getAttribute('data-modal-view'));
      modal.classList.remove('open');
      if (bill) openBillDetailModal(bill);
    });
  });

  if (!refreshOnly) {
    modal.classList.add('open');
    if (playSound) playUrgentAlertChime(true);
  }
}

async function fireLocalSwNotification(title, bodyText, tag, urgent = true) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    if ('serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.ready;
      await reg.showNotification(title, {
        body: bodyText,
        icon: './icons/icon-192.png',
        badge: './icons/icon-192.png',
        tag,
        renotify: true,
        requireInteraction: urgent,
        vibrate: urgent ? [350, 120, 350, 120, 500] : [200, 100, 200]
      });
      return;
    }
    new Notification(title, { body: bodyText, icon: './icons/icon-192.png', tag });
  } catch {}
}

/**
 * Enforces exact schedule while app is open:
 * - Prior to 5 days (1..5 days before due date): 12:00 Noon daily
 * - On day of due (and overdue): Every hour from 10:00 AM to EOD (22:00)
 */
function evaluateScheduledAlerts(isInitialLoad = false) {
  if (!storage.isDriveConnected() || storage.bills.length === 0) return;

  const now = new Date();
  const hour = now.getHours();
  const todayISO = getTodayISO();
  const hourPad = String(hour).padStart(2, '0');
  const currency = state.settings.currency || 'INR';

  const { overdue, dueToday, upcoming5Days } = getActiveDueAlertBuckets(storage.bills);
  const criticalItems = [...dueToday, ...overdue];

  if (criticalItems.length > 0) {
    const hourlyKey = `billvault_due_slot_${todayISO}-${hourPad}`;
    const alreadyFiredThisHour = localStorage.getItem(hourlyKey) === '1';

    if (hour >= 10 && hour <= 22 && !alreadyFiredThisHour) {
      localStorage.setItem(hourlyKey, '1');
      const totalAmt = criticalItems.reduce((s, x) => s + (Number(x.bill.amount) || 0), 0);
      const title = dueToday.length > 0
        ? `🚨 URGENT: ${dueToday.length} Bill${dueToday.length > 1 ? 's' : ''} DUE TODAY (${formatMoney(totalAmt, currency)})!`
        : `🚨 OVERDUE: ${overdue.length} Unpaid Bill${overdue.length > 1 ? 's' : ''} (${formatMoney(totalAmt, currency)})!`;
      const lines = criticalItems.slice(0, 3).map(({ bill, info }) =>
        `• ${bill.vendor}: ${formatMoney(bill.amount, bill.currency || currency)} (${info.sub})`
      );
      fireLocalSwNotification(title, lines.join('\n'), `billvault-due-today-${todayISO}-${hourPad}`, true);
      renderUrgentDueModalIfNeeded(true, false);
    } else if (isInitialLoad && !alreadyFiredThisHour) {
      localStorage.setItem(hourlyKey, '1');
      renderUrgentDueModalIfNeeded(true, false);
    }
  }

  if (upcoming5Days.length > 0 && hour === 12) {
    const noonKey = `billvault_noon5d_slot_${todayISO}-12`;
    if (localStorage.getItem(noonKey) !== '1') {
      localStorage.setItem(noonKey, '1');
      const upTotal = upcoming5Days.reduce((s, x) => s + (Number(x.bill.amount) || 0), 0);
      const title = `⚠️ ${upcoming5Days.length} Bill${upcoming5Days.length > 1 ? 's' : ''} Due Within 5 Days (${formatMoney(upTotal, currency)})`;
      const lines = upcoming5Days.slice(0, 3).map(({ bill, info }) =>
        `• ${bill.vendor}: ${formatMoney(bill.amount, bill.currency || currency)} — ${info.sub} (${bill.dueDate})`
      );
      fireLocalSwNotification(title, lines.join('\n'), `billvault-upcoming-${todayISO}-12`, false);
      playUrgentAlertChime(false);
    }
  }
}

function buildDateTree(bills, rootFolderName, dateMode = 'bill') {
  const tree = new Map();
  for (const b of bills) {
    const targetDate = dateMode === 'entered'
      ? getBillEnteredDate(b)
      : (dateMode === 'due' ? (b.dueDate || '') : b.date);
    if (!targetDate) continue;
    const seg = getDateFolderSegments(targetDate, rootFolderName);
    if (!tree.has(seg.year)) {
      tree.set(seg.year, { year: seg.year, total: 0, count: 0, months: new Map() });
    }
    const yNode = tree.get(seg.year);
    yNode.total += Number(b.amount) || 0;
    yNode.count += 1;

    if (!yNode.months.has(seg.month)) {
      yNode.months.set(seg.month, {
        monthFolder: seg.month,
        monthNum: seg.monthNum,
        monthName: seg.monthName,
        total: 0,
        count: 0,
        dates: new Map()
      });
    }
    const mNode = yNode.months.get(seg.month);
    mNode.total += Number(b.amount) || 0;
    mNode.count += 1;

    if (!mNode.dates.has(seg.date)) {
      mNode.dates.set(seg.date, {
        date: seg.date,
        total: 0,
        count: 0,
        folderId: dateMode === 'bill' ? (b.folderId || null) : null,
        bills: []
      });
    }
    const dNode = mNode.dates.get(seg.date);
    dNode.total += Number(b.amount) || 0;
    dNode.count += 1;
    if (dateMode === 'bill' && !dNode.folderId && b.folderId) dNode.folderId = b.folderId;
    dNode.bills.push(b);
  }
  return tree;
}

// ---------- Gate Views ----------
function renderLoadingCardHtml() {
  return `
    <div class="card" style="max-width:460px;margin:48px auto;text-align:center;padding:38px 24px;">
      <div style="display:inline-flex;align-items:center;gap:12px;font-size:15px;font-weight:600;color:var(--text-secondary);">
        <span class="spinner"></span>
        Loading bills from Google Drive...
      </div>
    </div>
  `;
}

function renderLoginGateHtml() {
  return `
    <div class="auth-screen-wrap">
      <div class="auth-card">
        <div class="auth-hero">
          <img src="./icons/icon.svg" alt="BillVault" />
          <h2>Sign in to BillVault</h2>
          <p>Enter your Admin or User account credentials to access your clinic bills.</p>
        </div>
        <div class="auth-error-box" id="authErrorBox" role="alert"></div>
        <form id="loginForm" style="display:flex;flex-direction:column;gap:13px;">
          <div class="form-field">
            <label class="form-label" for="loginUsernameInput">Username</label>
            <input class="input" type="text" id="loginUsernameInput" placeholder="e.g. admin" autocomplete="username" autocapitalize="none" spellcheck="false" required />
          </div>
          <div class="form-field">
            <label class="form-label" for="loginPasswordInput">Password</label>
            <div class="password-wrap">
              <input class="input" type="password" id="loginPasswordInput" placeholder="Enter your password" autocomplete="current-password" required />
              <button class="password-toggle-btn" type="button" data-toggle-pwd="loginPasswordInput" aria-label="Show password">👁️</button>
            </div>
          </div>
          <button class="btn btn-primary" id="loginSubmitBtn" type="submit" style="margin-top:4px;padding:11px 16px;">Sign In</button>
        </form>
        <div class="auth-role-summary">
          <strong>Access Levels:</strong><br/>
          🛡️ <strong>Admin</strong> — Add, scan, edit, mark paid, delete bills &amp; manage users.<br/>
          👁️ <strong>User</strong> — View bills, download receipts &amp; export CSV (read-only).
        </div>
      </div>
    </div>
  `;
}

function bindPasswordToggles(root) {
  root.querySelectorAll('[data-toggle-pwd]').forEach(btn => {
    btn.addEventListener('click', () => {
      const target = root.querySelector(`#${btn.getAttribute('data-toggle-pwd')}`);
      if (!target) return;
      const isPwd = target.type === 'password';
      target.type = isPwd ? 'text' : 'password';
      btn.textContent = isPwd ? '🙈' : '👁️';
      btn.setAttribute('aria-label', isPwd ? 'Hide password' : 'Show password');
    });
  });
}

function bindLoginGate(container) {
  bindPasswordToggles(container);
  container.querySelector('#loginUsernameInput')?.focus();

  container.querySelector('#loginForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = container.querySelector('#authErrorBox');
    const submitBtn = container.querySelector('#loginSubmitBtn');
    const username = container.querySelector('#loginUsernameInput')?.value.trim();
    const password = container.querySelector('#loginPasswordInput')?.value || '';
    if (!username || !password) return;

    errBox.className = 'auth-error-box';
    submitBtn.disabled = true;
    submitBtn.textContent = 'Signing in...';

    try {
      const user = await storage.login({ username, password });
      state.usersLoaded = false;
      state.view = 'overview';
      const todaySeg = getDateFolderSegments(getTodayISO(), storage.rootFolderName || 'Bills');
      state.expandedYears.add(todaySeg.year);
      state.expandedMonths.add(`${todaySeg.year}/${todaySeg.month}`);
      updateChrome();
      renderCurrentView();
      evaluateScheduledAlerts(true);
      showToast(`Welcome, ${user.displayName} (${user.role === 'admin' ? 'Admin' : 'View Only'})!`, 'success');
    } catch (err) {
      if (storage.needsSetup) {
        updateChrome();
        renderCurrentView();
        return;
      }
      errBox.textContent = err.message || 'Invalid username or password.';
      errBox.className = 'auth-error-box visible';
      submitBtn.disabled = false;
      submitBtn.textContent = 'Sign In';
    }
  });
}

function renderFirstAdminSetupHtml() {
  return `
    <div class="auth-screen-wrap" style="max-width:480px;">
      <div class="auth-card">
        <div class="auth-hero">
          <img src="./icons/icon.svg" alt="BillVault" />
          <h2>Create First Admin Account</h2>
          <p>Set up your Admin login once. Afterward, you can add View-Only Users or extra Admins from the <strong>Users</strong> tab.</p>
        </div>
        <div class="auth-error-box" id="setupErrorBox" role="alert"></div>
        <form id="setupAdminForm" style="display:flex;flex-direction:column;gap:12px;">
          <div class="form-field">
            <label class="form-label" for="setupDisplayNameInput">Full Name / Display Name *</label>
            <input class="input" type="text" id="setupDisplayNameInput" placeholder="e.g. Dr. Vishnoi" maxlength="64" required />
          </div>
          <div class="form-field">
            <label class="form-label" for="setupUsernameInput">Admin Username *</label>
            <input class="input" type="text" id="setupUsernameInput" placeholder="e.g. admin" autocomplete="username" autocapitalize="none" spellcheck="false" minlength="2" maxlength="32" required />
          </div>
          <div class="form-field">
            <label class="form-label" for="setupPasswordInput">Password * (min 4 characters)</label>
            <div class="password-wrap">
              <input class="input" type="password" id="setupPasswordInput" placeholder="Choose a secure password" autocomplete="new-password" minlength="4" maxlength="128" required />
              <button class="password-toggle-btn" type="button" data-toggle-pwd="setupPasswordInput" aria-label="Show password">👁️</button>
            </div>
          </div>
          <div class="form-field">
            <label class="form-label" for="setupConfirmPasswordInput">Confirm Password *</label>
            <input class="input" type="password" id="setupConfirmPasswordInput" placeholder="Re-enter password" autocomplete="new-password" minlength="4" maxlength="128" required />
          </div>
          ${storage.pinRequiredForSetup ? `
            <div class="form-field">
              <label class="form-label" for="setupPinInput">Existing Clinic Passcode (APP_PIN) *</label>
              <input class="input" type="password" id="setupPinInput" placeholder="Enter existing clinic passcode" required />
            </div>
          ` : ''}
          <button class="btn btn-primary" id="setupAdminSubmitBtn" type="submit" style="margin-top:4px;padding:11px 16px;">🛡️ Create Admin &amp; Sign In</button>
        </form>
        <div class="auth-role-summary">
          Stored securely in your private Google Drive (<code>billvault-users.json</code>) with salted scrypt password hashing — zero external database required.
        </div>
      </div>
    </div>
  `;
}

function bindFirstAdminSetup(container) {
  bindPasswordToggles(container);
  container.querySelector('#setupDisplayNameInput')?.focus();

  container.querySelector('#setupAdminForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = container.querySelector('#setupErrorBox');
    const submitBtn = container.querySelector('#setupAdminSubmitBtn');
    const displayName = container.querySelector('#setupDisplayNameInput')?.value.trim() || '';
    const username = container.querySelector('#setupUsernameInput')?.value.trim() || '';
    const password = container.querySelector('#setupPasswordInput')?.value || '';
    const confirmPassword = container.querySelector('#setupConfirmPasswordInput')?.value || '';
    const setupPin = container.querySelector('#setupPinInput')?.value.trim() || '';

    errBox.className = 'auth-error-box';

    if (password !== confirmPassword) {
      errBox.textContent = 'Passwords do not match.';
      errBox.className = 'auth-error-box visible';
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = 'Creating Admin...';

    try {
      const user = await storage.setupAdmin({ displayName, username, password, setupPin });
      state.usersLoaded = false;
      state.view = 'overview';
      const todaySeg = getDateFolderSegments(getTodayISO(), storage.rootFolderName || 'Bills');
      state.expandedYears.add(todaySeg.year);
      state.expandedMonths.add(`${todaySeg.year}/${todaySeg.month}`);
      updateChrome();
      renderCurrentView();
      evaluateScheduledAlerts(true);
      showToast(`Admin account "${user.username}" created! You can now add Users under the Users tab.`, 'success');
    } catch (err) {
      errBox.textContent = err.message || 'Could not create Admin account.';
      errBox.className = 'auth-error-box visible';
      submitBtn.disabled = false;
      submitBtn.textContent = '🛡️ Create Admin & Sign In';
    }
  });
}

function renderGlobalSetupCardHtml() {
  const origin = window.location.origin;
  const callbackUrl = `${origin}/api/auth/callback`;
  const missing = storage.missingEnv || [];
  const hasId = !missing.includes('GOOGLE_CLIENT_ID');
  const hasSecret = !missing.includes('GOOGLE_CLIENT_SECRET');
  const hasToken = !missing.includes('GOOGLE_REFRESH_TOKEN');

  return `
    <div class="card" style="max-width:680px;margin:20px auto;padding:28px;">
      <div style="display:flex;align-items:center;gap:12px;margin-bottom:14px;">
        <img src="./icons/icon.svg" alt="BillVault" style="width:44px;height:44px;border-radius:11px;" />
        <div>
          <h2 style="margin:0;font-size:20px;font-weight:800;">One-Time Global Google Drive Setup</h2>
          <div style="font-size:13px;color:var(--text-muted);">Configure once in Vercel — then every device connects automatically forever!</div>
        </div>
      </div>

      ${storage.lastError ? `
        <div style="padding:11px 14px;border-radius:10px;background:var(--danger-bg);color:var(--danger);font-size:13px;margin-bottom:16px;">
          <strong>Connection Error:</strong> ${escapeHtml(storage.lastError)}
        </div>
      ` : ''}

      <div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin-bottom:18px;">
        <div class="detail-stat">
          <div class="detail-stat-label">GOOGLE_CLIENT_ID</div>
          <div class="detail-stat-val">${hasId ? '✅ Set' : '❌ Missing'}</div>
        </div>
        <div class="detail-stat">
          <div class="detail-stat-label">GOOGLE_CLIENT_SECRET</div>
          <div class="detail-stat-val">${hasSecret ? '✅ Set' : '❌ Missing'}</div>
        </div>
        <div class="detail-stat">
          <div class="detail-stat-label">GOOGLE_REFRESH_TOKEN</div>
          <div class="detail-stat-val">${hasToken ? '✅ Set' : '❌ Missing'}</div>
        </div>
      </div>

      <ol class="setup-steps">
        <li class="setup-step">
          <span class="step-num">1</span>
          <div>
            In <strong>Google Cloud Console → Clients → BillVault Web</strong>, add this exact URL under <strong>Authorized redirect URIs</strong> and click Save:
            <div class="copy-box">
              <code>${escapeHtml(callbackUrl)}</code>
              <button class="btn btn-sm" id="copyCallbackBtn" type="button">Copy</button>
            </div>
          </div>
        </li>
        <li class="setup-step">
          <span class="step-num">2</span>
          <div>
            In <strong>Vercel → Project Settings → Environment Variables</strong>, add <code>GOOGLE_CLIENT_ID</code> and <code>GOOGLE_CLIENT_SECRET</code>, then <strong>Redeploy</strong>.
          </div>
        </li>
        <li class="setup-step">
          <span class="step-num">3</span>
          <div>
            Click the button below once to sign into Google and generate your permanent <code>GOOGLE_REFRESH_TOKEN</code>, paste it into Vercel Environment Variables, and <strong>Redeploy</strong>:
            <div style="margin-top:10px;">
              <a class="btn btn-primary" href="/api/auth/start" ${!storage.hasClientCreds ? 'style="opacity:0.65;"' : ''}>
                🔑 Generate Global Refresh Token →
              </a>
            </div>
          </div>
        </li>
      </ol>
    </div>
  `;
}

function bindGlobalSetupCard(container) {
  container.querySelector('#copyCallbackBtn')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(`${window.location.origin}/api/auth/callback`);
      showToast('Copied redirect URI!', 'success');
    } catch {
      showToast('Copy the URL manually.', 'info');
    }
  });
}

// ---------- Chrome & Navigation ----------
function updateChrome() {
  const isAuthed = storage.isAuthenticated();
  const isAdmin = storage.isAdmin();
  const currentUser = storage.getCurrentUser();
  const isAuthLocked = !state.loading && storage.configured && !isAuthed;

  if (isAuthed && !isAdmin && state.view === 'users') {
    state.view = 'overview';
  }

  document.body.classList.toggle('auth-locked', isAuthLocked);
  document.body.classList.toggle('role-admin', isAuthed && isAdmin);
  document.body.classList.toggle('role-user', isAuthed && !isAdmin);

  const bills = storage.bills;
  const uniqueDates = new Set(bills.map(b => b.date).filter(Boolean));
  const uniqueFirms = getKnownFirms(bills);
  const navBillCount = document.getElementById('navBillCount');
  const navDateCount = document.getElementById('navDateCount');
  const navFirmCount = document.getElementById('navFirmCount');
  const navUserCount = document.getElementById('navUserCount');
  if (navBillCount) navBillCount.textContent = bills.length;
  if (navDateCount) navDateCount.textContent = uniqueDates.size;
  if (navFirmCount) navFirmCount.textContent = uniqueFirms.length;
  if (navUserCount) navUserCount.textContent = storage.userCount || storage.users.length || '—';

  const sidebarSettingsLbl = document.getElementById('sidebarSettingsNavLabel');
  if (sidebarSettingsLbl) sidebarSettingsLbl.textContent = isAdmin ? 'Drive & Settings' : 'Settings';
  const mobileSettingsLbl = document.getElementById('mobileSettingsNavLabel');
  if (mobileSettingsLbl) mobileSettingsLbl.textContent = isAdmin ? 'Drive' : 'Settings';

  document.querySelectorAll('[data-view]').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-view') === state.view);
  });

  const titles = {
    overview: 'Overview',
    folders: 'Date Folders',
    firms: 'Firm Folders',
    bills: 'All Bills',
    users: 'Users & Roles',
    settings: isAdmin ? 'Drive & Settings' : 'Account & Settings'
  };
  document.getElementById('topbarTitle').textContent = isAuthLocked
    ? (storage.needsSetup ? 'Admin Setup' : 'Sign In')
    : (titles[state.view] || 'BillVault');

  const isDrive = storage.isDriveConnected();
  const driveAccount = storage.getUser();
  const pill = document.getElementById('topbarModePill');
  if (state.loading) {
    pill.className = 'pill-badge topbar-authed-only';
    pill.innerHTML = `Connecting...`;
  } else if (state.syncing && isDrive) {
    pill.className = 'pill-badge drive topbar-authed-only';
    pill.innerHTML = `<span class="status-dot drive"></span><span>Syncing...</span>`;
  } else if (isDrive && currentUser) {
    pill.className = `pill-badge ${isAdmin ? 'drive' : ''} topbar-authed-only`;
    pill.title = `Signed in as ${currentUser.displayName} (@${currentUser.username}) — ${isAdmin ? 'Admin' : 'View-Only User'}`;
    pill.innerHTML = isAdmin
      ? `<span>🛡️</span><span>Admin<span class="pill-prefix"> · ${escapeHtml(currentUser.username)}</span></span>`
      : `<span>👁️</span><span>View<span class="pill-prefix"> Only · ${escapeHtml(currentUser.username)}</span></span>`;
  } else {
    pill.className = 'pill-badge local topbar-authed-only';
    pill.innerHTML = `<span class="status-dot local"></span><span>Setup<span class="pill-prefix"> Needed</span></span>`;
  }

  const card = document.getElementById('sidebarStorageCard');
  if (isDrive && currentUser) {
    card.innerHTML = `
      <div class="account-mini-header">
        <div class="account-mini-name" title="${escapeHtml(currentUser.displayName)}">${escapeHtml(currentUser.displayName)}</div>
        <span class="role-pill ${isAdmin ? 'admin' : 'user'}">${isAdmin ? '🛡️ Admin' : '👁️ Viewer'}</span>
      </div>
      <div class="account-mini-sub">
        @${escapeHtml(currentUser.username)}${isAdmin && driveAccount?.email ? `<br/>${escapeHtml(driveAccount.email)}` : ''}
      </div>
      ${isAdmin && storage.rootFolderId ? `<a class="storage-action-btn" style="display:block;text-align:center;text-decoration:none;margin-top:0;margin-bottom:6px;" href="https://drive.google.com/drive/folders/${encodeURIComponent(storage.rootFolderId)}" target="_blank" rel="noopener">Open in Drive ↗</a>` : ''}
      <button class="storage-action-btn" id="sidebarSignOutBtn" type="button" style="margin-top:0;">Sign Out</button>
    `;
    document.getElementById('sidebarSignOutBtn')?.addEventListener('click', handleSignOut);
  } else {
    card.innerHTML = `
      <div class="storage-status-row">
        <span class="status-dot local"></span>
        <span>${state.loading ? 'Connecting...' : 'Setup Required'}</span>
      </div>
      <div class="storage-meta">${state.loading ? 'Connecting to your global Google Drive...' : 'Finish one-time Vercel environment setup to auto-connect all devices.'}</div>
      ${!state.loading ? `<button class="storage-action-btn" id="sidebarSetupBtn" type="button">Setup Global Drive →</button>` : ''}
    `;
    document.getElementById('sidebarSetupBtn')?.addEventListener('click', () => navigateTo('settings'));
  }
}

function navigateTo(view) {
  if (view === 'users' && !storage.isAdmin()) {
    showToast('Admin access required to manage users.', 'info');
    return;
  }
  state.view = view;
  updateChrome();
  renderCurrentView();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// ---------- Shared Bill Row Component ----------
function renderBillRowHtml(bill) {
  const cat = getCategoryMeta(bill.category);
  const fileCount = (bill.files || []).length;
  const enteredDate = getBillEnteredDate(bill);
  const dueInfo = bill.dueDate || bill.paid ? getDueStatusInfo(bill.dueDate, Boolean(bill.paid)) : null;
  const shortDueDate = bill.dueDate ? formatShortDate(bill.dueDate) : 'Paid';
  const isAdmin = storage.isAdmin();

  let dueColHtml = `<span class="due-none">—</span>`;
  if (dueInfo) {
    dueColHtml = `
      <div class="due-badge-wrap">
        <span class="due-badge ${dueInfo.cls} tabular" title="Due Date">${dueInfo.icon} ${escapeHtml(shortDueDate)}${dueInfo.sub && shortDueDate !== dueInfo.sub ? ` · ${escapeHtml(dueInfo.sub)}` : ''}</span>
        ${isAdmin && !bill.paid && bill.dueDate ? `<button class="btn btn-sm row-paid-btn" data-row-mark-paid="${escapeHtml(bill.id)}" type="button" title="Mark as Paid">✓ Paid</button>` : ''}
      </div>
    `;
  }

  return `
    <div class="bill-row ${dueInfo ? 'has-due' : 'no-due'}" data-bill-id="${escapeHtml(bill.id)}" role="button" tabindex="0">
      <div class="bill-cat-icon" style="background:${cat.bg};color:${cat.color};">${cat.icon}</div>
      <div class="bill-head">
        <div class="bill-vendor">${escapeHtml(bill.vendor)}</div>
        <div class="bill-firm-wrap"><span class="firm-badge" title="Billed Firm (Buyer Entity)">🏢 ${escapeHtml(getBillFirm(bill))}</span></div>
      </div>
      <div class="bill-right">
        <div class="bill-amount tabular">${escapeHtml(formatMoney(bill.amount, bill.currency || state.settings.currency))}</div>
        ${fileCount > 0 ? `<div class="bill-files-pill">📎 ${fileCount} file${fileCount > 1 ? 's' : ''}</div>` : `<div class="bill-no-file">No file</div>`}
      </div>
      <div class="bill-meta">
        <span class="meta-chip" title="Bill Date (printed on bill)">🧾 <strong>${escapeHtml(formatShortDate(bill.date))}</strong></span>
        <span class="meta-chip" title="Entered Date (added to app)">📥 ${escapeHtml(formatShortDate(enteredDate))}</span>
        <span class="meta-chip meta-cat">${escapeHtml(cat.label)}</span>
        <span class="bill-folder-chip" title="${escapeHtml(bill.folderPath)}">📁 ${escapeHtml(bill.folderPath)}</span>
      </div>
      <div class="bill-due-col ${dueInfo ? '' : 'empty-due'}">
        <div class="bill-col-label">Due Date</div>
        ${dueColHtml}
      </div>
    </div>
  `;
}

// Delegated once on #viewContainer (see bindGlobalEvents) — avoids attaching hundreds of per-row listeners
function bindBillRowClicks() {
  // Handled via event delegation on #viewContainer for fast zero-overhead renders
}

function checkGate(container) {
  if (state.loading) {
    container.innerHTML = renderLoadingCardHtml();
    return true;
  }
  if (!storage.configured) {
    container.innerHTML = renderGlobalSetupCardHtml();
    bindGlobalSetupCard(container);
    return true;
  }
  if (storage.needsSetup) {
    container.innerHTML = renderFirstAdminSetupHtml();
    bindFirstAdminSetup(container);
    return true;
  }
  if (!storage.isAuthenticated()) {
    container.innerHTML = renderLoginGateHtml();
    bindLoginGate(container);
    return true;
  }
  if (!storage.isDriveConnected()) {
    container.innerHTML = renderGlobalSetupCardHtml();
    bindGlobalSetupCard(container);
    return true;
  }
  return false;
}

// ---------- VIEW 1: Overview ----------
function renderOverview(container) {
  if (checkGate(container)) return;

  const bills = storage.bills;
  const currency = state.settings.currency || 'INR';
  const now = new Date();
  const thisMonthPrefix = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

  const years = getAvailableYears(bills);
  if (!years.includes(state.selectedChartYear)) {
    state.selectedChartYear = years[0];
  }

  const thisMonthBills = bills.filter(b => (b.date || '').startsWith(thisMonthPrefix));
  const thisMonthSum = thisMonthBills.reduce((s, b) => s + (Number(b.amount) || 0), 0);
  const yearBills = bills.filter(b => (b.date || '').startsWith(state.selectedChartYear));
  const yearSum = yearBills.reduce((s, b) => s + (Number(b.amount) || 0), 0);
  const allSum = bills.reduce((s, b) => s + (Number(b.amount) || 0), 0);
  const avgBill = bills.length > 0 ? allSum / bills.length : 0;
  const totalFiles = bills.reduce((s, b) => s + ((b.files || []).length), 0);

  const recentBills = bills.slice(0, 6);

  container.innerHTML = `
    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label"><span>This Month (${MONTH_NAMES[now.getMonth()].slice(0, 3)})</span><span>📅</span></div>
        <div class="kpi-value tabular">${escapeHtml(formatMoney(thisMonthSum, currency))}</div>
        <div class="kpi-sub">${thisMonthBills.length} bill${thisMonthBills.length === 1 ? '' : 's'} recorded</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label"><span>Total in ${escapeHtml(state.selectedChartYear)}</span><span>📈</span></div>
        <div class="kpi-value tabular">${escapeHtml(formatMoney(yearSum, currency))}</div>
        <div class="kpi-sub">${yearBills.length} bill${yearBills.length === 1 ? '' : 's'} in ${escapeHtml(state.selectedChartYear)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label"><span>Bills & Files Stored</span><span>🧾</span></div>
        <div class="kpi-value tabular">${bills.length}</div>
        <div class="kpi-sub">${totalFiles} receipt file${totalFiles === 1 ? '' : 's'} in Drive</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label"><span>Average Bill</span><span>💡</span></div>
        <div class="kpi-value tabular">${escapeHtml(formatMoney(avgBill, currency))}</div>
        <div class="kpi-sub">Across all stored dates</div>
      </div>
    </div>

    <div class="dashboard-grid">
      <section class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Monthly Spending</h2>
            <div class="card-subtitle">Click any month bar to open its Google Drive date folder</div>
          </div>
          <select class="select" id="chartYearSelect" style="width:auto;min-width:96px;padding:6px 10px;">
            ${years.map(y => `<option value="${y}" ${y === state.selectedChartYear ? 'selected' : ''}>${y}</option>`).join('')}
          </select>
        </div>
        <div class="chart-wrap" id="monthlyChartContainer"></div>
      </section>

      <section class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Top Categories</h2>
            <div class="card-subtitle">Spending breakdown for ${escapeHtml(state.selectedChartYear)}</div>
          </div>
        </div>
        <div id="categoryBreakdownContainer"></div>
      </section>
    </div>

    <section class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Recent Bills</h2>
          <div class="card-subtitle">Latest receipts stored in Google Drive</div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button class="btn btn-sm" id="overviewViewAllBtn" type="button">View All →</button>
          ${storage.isAdmin() ? `<button class="btn btn-sm btn-primary" id="overviewScanBillBtn" type="button">📷 Scan Bill</button>` : ''}
        </div>
      </div>
      ${recentBills.length > 0
        ? `<div class="bill-list">${recentBills.map(renderBillRowHtml).join('')}</div>`
        : `<div class="empty-state">
            <div class="empty-icon">${storage.isAdmin() ? '📷' : '🧾'}</div>
            <div class="empty-title">${storage.isAdmin() ? 'Snap your first bill' : 'No bills uploaded yet'}</div>
            <p>${storage.isAdmin()
              ? 'Click below to capture or pick a bill image — BillVault will auto-detect the vendor, date, and amount and store it in Google Drive.'
              : 'Bills uploaded by an Admin will appear here automatically for you to browse and download.'}</p>
            ${storage.isAdmin() ? `<button class="btn btn-primary" id="emptyScanBillBtn" type="button">📷 Scan &amp; Auto-Fill Bill</button>` : ''}
          </div>`}
    </section>
  `;

  document.getElementById('chartYearSelect').addEventListener('change', (e) => {
    state.selectedChartYear = e.target.value;
    renderOverview(container);
  });

  renderMonthlyChart(
    document.getElementById('monthlyChartContainer'),
    bills,
    state.selectedChartYear,
    currency,
    (yr, monthNum) => {
      const mName = `${monthNum}-${MONTH_NAMES[parseInt(monthNum, 10) - 1]}`;
      state.expandedYears.add(yr);
      state.expandedMonths.add(`${yr}/${mName}`);
      state.folderSelection = { year: yr, month: mName, date: null };
      navigateTo('folders');
    }
  );

  renderCategoryBreakdown(
    document.getElementById('categoryBreakdownContainer'),
    yearBills.length > 0 ? yearBills : bills,
    currency
  );

  document.getElementById('overviewViewAllBtn')?.addEventListener('click', () => navigateTo('bills'));
  document.getElementById('overviewScanBillBtn')?.addEventListener('click', triggerOneTapQuickScan);
  document.getElementById('emptyScanBillBtn')?.addEventListener('click', triggerOneTapQuickScan);
  bindBillRowClicks(container);
}

// ---------- VIEW 2: Date-Wise Folder Explorer ----------
function renderDateFolders(container) {
  if (checkGate(container)) return;

  const bills = storage.bills;
  const rootName = storage.rootFolderName || 'Bills';
  const currency = state.settings.currency || 'INR';
  const dateMode = state.folderDateMode || 'bill';
  const getTargetDate = (b) => {
    if (dateMode === 'entered') return getBillEnteredDate(b);
    if (dateMode === 'due') return b.dueDate || '';
    return b.date;
  };

  const tree = buildDateTree(bills, rootName, dateMode);
  const sel = state.folderSelection;

  const sortedYears = Array.from(tree.values()).sort((a, b) => b.year.localeCompare(a.year));

  let filtered = dateMode === 'due' ? bills.filter(b => Boolean(b.dueDate)) : bills;
  let activeFolderId = dateMode === 'bill' ? storage.rootFolderId : null;
  if (sel.year) {
    filtered = filtered.filter(b => getDateFolderSegments(getTargetDate(b), rootName).year === sel.year);
  }
  if (sel.month) {
    filtered = filtered.filter(b => getDateFolderSegments(getTargetDate(b), rootName).month === sel.month);
  }
  if (sel.date) {
    filtered = filtered.filter(b => getTargetDate(b) === sel.date);
    if (dateMode === 'bill') {
      const matchingDate = filtered.find(b => b.folderId);
      if (matchingDate) activeFolderId = matchingDate.folderId;
    }
  }

  const filteredTotal = filtered.reduce((s, b) => s + (Number(b.amount) || 0), 0);

  let treeHtml = `
    <button class="tree-node-btn ${!sel.year ? 'active' : ''}" data-select-root="1" type="button">
      <span>🗂️</span>
      <span>${escapeHtml(rootName)} (${dateMode === 'due' ? 'With Due Date' : 'All'})</span>
      <span class="tree-node-count">${dateMode === 'due' ? bills.filter(b => Boolean(b.dueDate)).length : bills.length}</span>
    </button>
  `;

  for (const yNode of sortedYears) {
    const yExpanded = state.expandedYears.has(yNode.year);
    const yActive = sel.year === yNode.year && !sel.month;
    treeHtml += `
      <div class="tree-children" style="margin-left:8px;">
        <button class="tree-node-btn ${yActive ? 'active' : ''}" data-select-year="${escapeHtml(yNode.year)}" type="button">
          <span>${yExpanded ? '▾' : '▸'}</span>
          <span>📁 ${escapeHtml(yNode.year)}</span>
          <span class="tree-node-count">${yNode.count}</span>
        </button>
    `;

    if (yExpanded) {
      const sortedMonths = Array.from(yNode.months.values()).sort((a, b) => b.monthNum.localeCompare(a.monthNum));
      treeHtml += `<div class="tree-children">`;
      for (const mNode of sortedMonths) {
        const mKey = `${yNode.year}/${mNode.monthFolder}`;
        const mExpanded = state.expandedMonths.has(mKey);
        const mActive = sel.year === yNode.year && sel.month === mNode.monthFolder && !sel.date;
        treeHtml += `
          <button class="tree-node-btn ${mActive ? 'active' : ''}" data-select-month="${escapeHtml(yNode.year)}|${escapeHtml(mNode.monthFolder)}" type="button">
            <span>${mExpanded ? '▾' : '▸'}</span>
            <span>📂 ${escapeHtml(mNode.monthFolder)}</span>
            <span class="tree-node-count">${mNode.count}</span>
          </button>
        `;
        if (mExpanded) {
          const sortedDates = Array.from(mNode.dates.values()).sort((a, b) => b.date.localeCompare(a.date));
          treeHtml += `<div class="tree-children">`;
          for (const dNode of sortedDates) {
            const dActive = sel.date === dNode.date;
            treeHtml += `
              <button class="tree-node-btn ${dActive ? 'active' : ''}" data-select-date="${escapeHtml(yNode.year)}|${escapeHtml(mNode.monthFolder)}|${escapeHtml(dNode.date)}" type="button">
                <span>📅</span>
                <span class="mono" style="font-size:12.5px;">${escapeHtml(dNode.date)}</span>
                <span class="tree-node-count">${dNode.count}</span>
              </button>
            `;
          }
          treeHtml += `</div>`;
        }
      }
      treeHtml += `</div>`;
    }
    treeHtml += `</div>`;
  }

  const dateGroups = new Map();
  for (const b of filtered) {
    const keyDate = getTargetDate(b);
    if (!dateGroups.has(keyDate)) dateGroups.set(keyDate, []);
    dateGroups.get(keyDate).push(b);
  }
  const sortedGroupEntries = Array.from(dateGroups.entries()).sort((a, b) => b[0].localeCompare(a[0]));

  const dateTypeLabel = dateMode === 'entered'
    ? '📥 Entered'
    : (dateMode === 'due' ? '⏰ Due Date' : '🧾 Bill Date');
  const groupsHtml = sortedGroupEntries.length > 0
    ? sortedGroupEntries.map(([dateStr, groupBills]) => {
        const daySum = groupBills.reduce((s, b) => s + (Number(b.amount) || 0), 0);
        return `
          <div class="date-group-header">
            <div class="date-group-title">
              <span>${dateTypeLabel}: ${escapeHtml(formatReadableDate(dateStr))}</span>
              <span class="mono" style="font-size:11.5px;color:var(--text-muted);">(${escapeHtml(dateStr)})</span>
            </div>
            <div class="date-group-sum tabular">${escapeHtml(formatMoney(daySum, currency))}</div>
          </div>
          <div class="bill-list">
            ${groupBills.map(renderBillRowHtml).join('')}
          </div>
        `;
      }).join('')
    : `<div class="empty-state card">
        <div class="empty-icon">📂</div>
        <div class="empty-title">No bills stored in this folder yet</div>
        <p>${storage.isAdmin()
          ? 'Scan a bill image to automatically create its date folder in Google Drive.'
          : 'No bills have been uploaded for this date yet.'}</p>
        ${storage.isAdmin() ? `<button class="btn btn-primary" id="folderEmptyScanBtn" type="button">📷 Scan Bill</button>` : ''}
      </div>`;

  const crumbs = [
    `<button class="crumb-btn" data-crumb="root" type="button">📁 ${escapeHtml(rootName)}</button>`
  ];
  if (sel.year) {
    crumbs.push(`<span class="crumb-sep">/</span><button class="crumb-btn" data-crumb="year" type="button">${escapeHtml(sel.year)}</button>`);
  }
  if (sel.month) {
    crumbs.push(`<span class="crumb-sep">/</span><button class="crumb-btn" data-crumb="month" type="button">${escapeHtml(sel.month)}</button>`);
  }
  if (sel.date) {
    crumbs.push(`<span class="crumb-sep">/</span><button class="crumb-btn" data-crumb="date" type="button">${escapeHtml(sel.date)}</button>`);
  }

  const treeTitleText = dateMode === 'entered'
    ? 'Grouped by Entered Date'
    : (dateMode === 'due' ? 'Grouped by Due Date' : 'Google Drive Hierarchy (Bill Date)');

  container.innerHTML = `
    <div class="explorer-layout">
      <aside class="tree-panel">
        <div class="tree-title">${treeTitleText}</div>
        <div class="segmented-toggle" role="tablist" aria-label="Group date mode">
          <button class="segmented-btn ${dateMode === 'bill' ? 'active' : ''}" data-folder-mode="bill" type="button">🧾 Bill</button>
          <button class="segmented-btn ${dateMode === 'due' ? 'active' : ''}" data-folder-mode="due" type="button">⏰ Due</button>
          <button class="segmented-btn ${dateMode === 'entered' ? 'active' : ''}" data-folder-mode="entered" type="button">📥 Entered</button>
        </div>
        ${treeHtml}
      </aside>

      <div>
        <div class="breadcrumb-bar">
          <div class="breadcrumbs">${crumbs.join('')}</div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <span class="tabular" style="font-size:13px;font-weight:700;color:var(--text-secondary);">
              ${filtered.length} bill${filtered.length === 1 ? '' : 's'} · ${escapeHtml(formatMoney(filteredTotal, currency))}
            </span>
            ${storage.isAdmin() && activeFolderId ? `<a class="btn btn-sm" href="https://drive.google.com/drive/folders/${encodeURIComponent(activeFolderId)}" target="_blank" rel="noopener">Open in Drive ↗</a>` : ''}
            ${storage.isAdmin() ? `<button class="btn btn-sm btn-primary" id="folderAddBillBtn" type="button">📷 Scan / Add Bill</button>` : ''}
          </div>
        </div>
        ${groupsHtml}
      </div>
    </div>
  `;

  container.querySelectorAll('[data-folder-mode]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.folderDateMode = btn.getAttribute('data-folder-mode');
      state.folderSelection = { year: null, month: null, date: null };
      renderDateFolders(container);
    });
  });

  container.querySelector('[data-select-root]')?.addEventListener('click', () => {
    state.folderSelection = { year: null, month: null, date: null };
    renderDateFolders(container);
  });

  container.querySelectorAll('[data-select-year]').forEach(btn => {
    btn.addEventListener('click', () => {
      const yr = btn.getAttribute('data-select-year');
      if (state.folderSelection.year === yr && !state.folderSelection.month) {
        if (state.expandedYears.has(yr)) state.expandedYears.delete(yr);
        else state.expandedYears.add(yr);
      } else {
        state.expandedYears.add(yr);
      }
      state.folderSelection = { year: yr, month: null, date: null };
      renderDateFolders(container);
    });
  });

  container.querySelectorAll('[data-select-month]').forEach(btn => {
    btn.addEventListener('click', () => {
      const [yr, mFolder] = btn.getAttribute('data-select-month').split('|');
      const key = `${yr}/${mFolder}`;
      if (state.folderSelection.month === mFolder && !state.folderSelection.date) {
        if (state.expandedMonths.has(key)) state.expandedMonths.delete(key);
        else state.expandedMonths.add(key);
      } else {
        state.expandedMonths.add(key);
      }
      state.expandedYears.add(yr);
      state.folderSelection = { year: yr, month: mFolder, date: null };
      renderDateFolders(container);
    });
  });

  container.querySelectorAll('[data-select-date]').forEach(btn => {
    btn.addEventListener('click', () => {
      const [yr, mFolder, d] = btn.getAttribute('data-select-date').split('|');
      state.expandedYears.add(yr);
      state.expandedMonths.add(`${yr}/${mFolder}`);
      state.folderSelection = { year: yr, month: mFolder, date: d };
      renderDateFolders(container);
    });
  });

  container.querySelector('[data-crumb="root"]')?.addEventListener('click', () => {
    state.folderSelection = { year: null, month: null, date: null };
    renderDateFolders(container);
  });
  container.querySelector('[data-crumb="year"]')?.addEventListener('click', () => {
    state.folderSelection = { year: sel.year, month: null, date: null };
    renderDateFolders(container);
  });
  container.querySelector('[data-crumb="month"]')?.addEventListener('click', () => {
    state.folderSelection = { year: sel.year, month: sel.month, date: null };
    renderDateFolders(container);
  });

  document.getElementById('folderAddBillBtn')?.addEventListener('click', () => {
    if (sel.date && dateMode === 'bill') openBillFormModal(null, sel.date);
    else triggerOneTapQuickScan();
  });
  document.getElementById('folderEmptyScanBtn')?.addEventListener('click', triggerOneTapQuickScan);
  bindBillRowClicks(container);
}

// ---------- VIEW 2B: Firm Folders Explorer (Firm -> Year -> Month -> Date) ----------
function buildFirmTree(bills, rootFolderName, dateMode = 'bill') {
  const firmTree = new Map();
  for (const b of bills) {
    const firm = getBillFirm(b);
    const targetDate = dateMode === 'entered'
      ? getBillEnteredDate(b)
      : (dateMode === 'due' ? (b.dueDate || '') : b.date);
    if (!targetDate) continue;

    if (!firmTree.has(firm)) {
      firmTree.set(firm, {
        firm,
        firmId: b.firmId || null,
        total: 0,
        count: 0,
        unpaidDueCount: 0,
        years: new Map()
      });
    }
    const fNode = firmTree.get(firm);
    fNode.total += Number(b.amount) || 0;
    fNode.count += 1;
    if (!fNode.firmId && b.firmId) fNode.firmId = b.firmId;
    if (b.dueDate && !b.paid) fNode.unpaidDueCount += 1;

    const seg = getDateFolderSegments(targetDate, rootFolderName, firm);
    if (!fNode.years.has(seg.year)) {
      fNode.years.set(seg.year, { year: seg.year, total: 0, count: 0, months: new Map() });
    }
    const yNode = fNode.years.get(seg.year);
    yNode.total += Number(b.amount) || 0;
    yNode.count += 1;

    if (!yNode.months.has(seg.month)) {
      yNode.months.set(seg.month, {
        monthFolder: seg.month,
        monthNum: seg.monthNum,
        monthName: seg.monthName,
        total: 0,
        count: 0,
        dates: new Map()
      });
    }
    const mNode = yNode.months.get(seg.month);
    mNode.total += Number(b.amount) || 0;
    mNode.count += 1;

    if (!mNode.dates.has(seg.date)) {
      mNode.dates.set(seg.date, {
        date: seg.date,
        total: 0,
        count: 0,
        folderId: dateMode === 'bill' ? (b.folderId || null) : null,
        bills: []
      });
    }
    const dNode = mNode.dates.get(seg.date);
    dNode.total += Number(b.amount) || 0;
    dNode.count += 1;
    if (dateMode === 'bill' && !dNode.folderId && b.folderId) dNode.folderId = b.folderId;
    dNode.bills.push(b);
  }
  return firmTree;
}

function renderFirmsExplorer(container) {
  if (checkGate(container)) return;

  const bills = storage.bills;
  const rootName = storage.rootFolderName || 'Bills';
  const currency = state.settings.currency || 'INR';
  const dateMode = state.firmDateMode || 'bill';
  const getTargetDate = (b) => {
    if (dateMode === 'entered') return getBillEnteredDate(b);
    if (dateMode === 'due') return b.dueDate || '';
    return b.date;
  };

  const firmTree = buildFirmTree(bills, rootName, dateMode);
  const sortedFirms = Array.from(firmTree.values()).sort((a, b) => {
    if (a.firm === 'General' && b.firm !== 'General') return 1;
    if (b.firm === 'General' && a.firm !== 'General') return -1;
    return b.count - a.count || a.firm.localeCompare(b.firm);
  });

  // Auto-expand first firm if none expanded yet
  if (state.expandedFirms.size === 0 && sortedFirms.length > 0) {
    const firstFirm = sortedFirms[0].firm;
    state.expandedFirms.add(firstFirm);
    const curYr = String(new Date().getFullYear());
    state.expandedFirmYears.add(`${firstFirm}|${curYr}`);
  }

  const sel = state.firmSelection;

  // Filter bills according to Firm -> Year -> Month -> Date selection
  let filtered = dateMode === 'due' ? bills.filter(b => Boolean(b.dueDate)) : bills;
  let activeDriveFolderId = dateMode === 'bill' ? storage.rootFolderId : null;

  if (sel.firm) {
    filtered = filtered.filter(b => getBillFirm(b) === sel.firm);
    const fNode = firmTree.get(sel.firm);
    if (dateMode === 'bill' && fNode?.firmId) activeDriveFolderId = fNode.firmId;
  }
  if (sel.year) {
    filtered = filtered.filter(b => getDateFolderSegments(getTargetDate(b), rootName, getBillFirm(b)).year === sel.year);
  }
  if (sel.month) {
    filtered = filtered.filter(b => getDateFolderSegments(getTargetDate(b), rootName, getBillFirm(b)).month === sel.month);
  }
  if (sel.date) {
    filtered = filtered.filter(b => getTargetDate(b) === sel.date);
    if (dateMode === 'bill') {
      const matchBill = filtered.find(b => b.folderId);
      if (matchBill) activeDriveFolderId = matchBill.folderId;
    }
  }

  const filteredTotal = filtered.reduce((s, b) => s + (Number(b.amount) || 0), 0);

  // Top Firm Summary Cards
  const firmCardsHtml = sortedFirms.length > 0 ? `
    <div class="firm-cards-grid">
      ${sortedFirms.map(fNode => `
        <button class="firm-summary-card ${sel.firm === fNode.firm ? 'active' : ''}" data-card-firm="${escapeHtml(fNode.firm)}" type="button">
          <div class="firm-summary-name">
            <span>🏢</span>
            <span>${escapeHtml(fNode.firm)}</span>
          </div>
          <div class="firm-summary-amount tabular">${escapeHtml(formatMoney(fNode.total, currency))}</div>
          <div class="firm-summary-meta">
            ${fNode.count} bill${fNode.count === 1 ? '' : 's'}${fNode.unpaidDueCount > 0 ? ` · <span style="color:var(--danger);font-weight:700;">${fNode.unpaidDueCount} due</span>` : ''}
          </div>
        </button>
      `).join('')}
    </div>
  ` : '';

  // Left Tree Panel: All Firms -> Firm -> Year -> Month -> Date
  const rootCount = dateMode === 'due' ? bills.filter(b => Boolean(b.dueDate)).length : bills.length;
  let treeHtml = `
    <button class="tree-node-btn ${!sel.firm ? 'active' : ''}" data-firm-root="1" type="button">
      <span>🗂️</span>
      <span>All Firms</span>
      <span class="tree-node-count">${rootCount}</span>
    </button>
  `;

  for (const fNode of sortedFirms) {
    const fExpanded = state.expandedFirms.has(fNode.firm);
    const fActive = sel.firm === fNode.firm && !sel.year;
    treeHtml += `
      <div class="tree-children" style="margin-left:6px;">
        <button class="tree-node-btn ${fActive ? 'active' : ''}" data-select-firm="${escapeHtml(fNode.firm)}" type="button">
          <span>${fExpanded ? '▾' : '▸'}</span>
          <span>🏢 ${escapeHtml(fNode.firm)}</span>
          <span class="tree-node-count">${fNode.count}</span>
        </button>
    `;

    if (fExpanded) {
      const sortedYears = Array.from(fNode.years.values()).sort((a, b) => b.year.localeCompare(a.year));
      treeHtml += `<div class="tree-children">`;
      for (const yNode of sortedYears) {
        const yKey = `${fNode.firm}|${yNode.year}`;
        const yExpanded = state.expandedFirmYears.has(yKey);
        const yActive = sel.firm === fNode.firm && sel.year === yNode.year && !sel.month;
        treeHtml += `
          <button class="tree-node-btn ${yActive ? 'active' : ''}" data-select-firm-year="${escapeHtml(fNode.firm)}||${escapeHtml(yNode.year)}" type="button">
            <span>${yExpanded ? '▾' : '▸'}</span>
            <span>📁 ${escapeHtml(yNode.year)}</span>
            <span class="tree-node-count">${yNode.count}</span>
          </button>
        `;

        if (yExpanded) {
          const sortedMonths = Array.from(yNode.months.values()).sort((a, b) => b.monthNum.localeCompare(a.monthNum));
          treeHtml += `<div class="tree-children">`;
          for (const mNode of sortedMonths) {
            const mKey = `${fNode.firm}|${yNode.year}|${mNode.monthFolder}`;
            const mExpanded = state.expandedFirmMonths.has(mKey);
            const mActive = sel.firm === fNode.firm && sel.year === yNode.year && sel.month === mNode.monthFolder && !sel.date;
            treeHtml += `
              <button class="tree-node-btn ${mActive ? 'active' : ''}" data-select-firm-month="${escapeHtml(fNode.firm)}||${escapeHtml(yNode.year)}||${escapeHtml(mNode.monthFolder)}" type="button">
                <span>${mExpanded ? '▾' : '▸'}</span>
                <span>📂 ${escapeHtml(mNode.monthFolder)}</span>
                <span class="tree-node-count">${mNode.count}</span>
              </button>
            `;

            if (mExpanded) {
              const sortedDates = Array.from(mNode.dates.values()).sort((a, b) => b.date.localeCompare(a.date));
              treeHtml += `<div class="tree-children">`;
              for (const dNode of sortedDates) {
                const dActive = sel.firm === fNode.firm && sel.date === dNode.date;
                treeHtml += `
                  <button class="tree-node-btn ${dActive ? 'active' : ''}" data-select-firm-date="${escapeHtml(fNode.firm)}||${escapeHtml(yNode.year)}||${escapeHtml(mNode.monthFolder)}||${escapeHtml(dNode.date)}" type="button">
                    <span>📅</span>
                    <span class="mono" style="font-size:12.5px;">${escapeHtml(dNode.date)}</span>
                    <span class="tree-node-count">${dNode.count}</span>
                  </button>
                `;
              }
              treeHtml += `</div>`;
            }
          }
          treeHtml += `</div>`;
        }
      }
      treeHtml += `</div>`;
    }
    treeHtml += `</div>`;
  }

  // Group filtered bills by target date
  const dateGroups = new Map();
  for (const b of filtered) {
    const keyDate = getTargetDate(b);
    if (!dateGroups.has(keyDate)) dateGroups.set(keyDate, []);
    dateGroups.get(keyDate).push(b);
  }
  const sortedGroupEntries = Array.from(dateGroups.entries()).sort((a, b) => b[0].localeCompare(a[0]));

  const dateTypeLabel = dateMode === 'entered'
    ? '📥 Entered'
    : (dateMode === 'due' ? '⏰ Due Date' : '🧾 Bill Date');

  const groupsHtml = sortedGroupEntries.length > 0
    ? sortedGroupEntries.map(([dateStr, groupBills]) => {
        const daySum = groupBills.reduce((s, b) => s + (Number(b.amount) || 0), 0);
        return `
          <div class="date-group-header">
            <div class="date-group-title">
              <span>${dateTypeLabel}: ${escapeHtml(formatReadableDate(dateStr))}</span>
              <span class="mono" style="font-size:11.5px;color:var(--text-muted);">(${escapeHtml(dateStr)})</span>
            </div>
            <div class="date-group-sum tabular">${escapeHtml(formatMoney(daySum, currency))}</div>
          </div>
          <div class="bill-list">
            ${groupBills.map(renderBillRowHtml).join('')}
          </div>
        `;
      }).join('')
    : `<div class="empty-state card">
        <div class="empty-icon">🏢</div>
        <div class="empty-title">No bills in this firm folder yet</div>
        <p>${storage.isAdmin()
          ? 'Scan any bill — Gemini 3 AI will automatically read the Billed Firm ("Bill To") and create its firm &amp; date folders in Google Drive.'
          : 'No bills have been uploaded for this firm yet.'}</p>
        ${storage.isAdmin() ? `<button class="btn btn-primary" id="firmEmptyScanBtn" type="button">📷 Scan &amp; Auto-Detect Firm</button>` : ''}
      </div>`;

  const crumbs = [
    `<button class="crumb-btn" data-fcrumb="root" type="button">📁 ${escapeHtml(rootName)}</button>`
  ];
  if (sel.firm) {
    crumbs.push(`<span class="crumb-sep">/</span><button class="crumb-btn" data-fcrumb="firm" type="button">🏢 ${escapeHtml(sel.firm)}</button>`);
  }
  if (sel.year) {
    crumbs.push(`<span class="crumb-sep">/</span><button class="crumb-btn" data-fcrumb="year" type="button">${escapeHtml(sel.year)}</button>`);
  }
  if (sel.month) {
    crumbs.push(`<span class="crumb-sep">/</span><button class="crumb-btn" data-fcrumb="month" type="button">${escapeHtml(sel.month)}</button>`);
  }
  if (sel.date) {
    crumbs.push(`<span class="crumb-sep">/</span><button class="crumb-btn" data-fcrumb="date" type="button">${escapeHtml(sel.date)}</button>`);
  }

  container.innerHTML = `
    ${firmCardsHtml}
    <div class="explorer-layout">
      <aside class="tree-panel">
        <div class="tree-title">Billed Firm Hierarchy</div>
        <div class="segmented-toggle" role="tablist" aria-label="Firm date mode">
          <button class="segmented-btn ${dateMode === 'bill' ? 'active' : ''}" data-firm-mode="bill" type="button">🧾 Bill</button>
          <button class="segmented-btn ${dateMode === 'due' ? 'active' : ''}" data-firm-mode="due" type="button">⏰ Due</button>
          <button class="segmented-btn ${dateMode === 'entered' ? 'active' : ''}" data-firm-mode="entered" type="button">📥 Entered</button>
        </div>
        ${treeHtml}
      </aside>

      <div>
        <div class="breadcrumb-bar">
          <div class="breadcrumbs">${crumbs.join('')}</div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <span class="tabular" style="font-size:13px;font-weight:700;color:var(--text-secondary);">
              ${filtered.length} bill${filtered.length === 1 ? '' : 's'} · ${escapeHtml(formatMoney(filteredTotal, currency))}
            </span>
            ${storage.isAdmin() && activeDriveFolderId ? `<a class="btn btn-sm" href="https://drive.google.com/drive/folders/${encodeURIComponent(activeDriveFolderId)}" target="_blank" rel="noopener">Open in Drive ↗</a>` : ''}
            ${storage.isAdmin() ? `<button class="btn btn-sm btn-primary" id="firmAddBillBtn" type="button">📷 Scan / Add Bill</button>` : ''}
          </div>
        </div>
        ${groupsHtml}
      </div>
    </div>
  `;

  // Bind top firm summary cards
  container.querySelectorAll('[data-card-firm]').forEach(card => {
    card.addEventListener('click', () => {
      const firm = card.getAttribute('data-card-firm');
      if (state.firmSelection.firm === firm && !state.firmSelection.year) {
        state.firmSelection = { firm: null, year: null, month: null, date: null };
      } else {
        state.expandedFirms.add(firm);
        const fNode = firmTree.get(firm);
        const firstYr = fNode ? Array.from(fNode.years.keys()).sort((a, b) => b.localeCompare(a))[0] : null;
        if (firstYr) state.expandedFirmYears.add(`${firm}|${firstYr}`);
        state.firmSelection = { firm, year: null, month: null, date: null };
      }
      renderFirmsExplorer(container);
    });
  });

  // Bind date-mode toggle
  container.querySelectorAll('[data-firm-mode]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.firmDateMode = btn.getAttribute('data-firm-mode');
      state.firmSelection = { firm: sel.firm, year: null, month: null, date: null };
      renderFirmsExplorer(container);
    });
  });

  // Bind tree nodes
  container.querySelector('[data-firm-root]')?.addEventListener('click', () => {
    state.firmSelection = { firm: null, year: null, month: null, date: null };
    renderFirmsExplorer(container);
  });

  container.querySelectorAll('[data-select-firm]').forEach(btn => {
    btn.addEventListener('click', () => {
      const firm = btn.getAttribute('data-select-firm');
      if (state.firmSelection.firm === firm && !state.firmSelection.year) {
        if (state.expandedFirms.has(firm)) state.expandedFirms.delete(firm);
        else state.expandedFirms.add(firm);
      } else {
        state.expandedFirms.add(firm);
      }
      state.firmSelection = { firm, year: null, month: null, date: null };
      renderFirmsExplorer(container);
    });
  });

  container.querySelectorAll('[data-select-firm-year]').forEach(btn => {
    btn.addEventListener('click', () => {
      const [firm, yr] = btn.getAttribute('data-select-firm-year').split('||');
      const key = `${firm}|${yr}`;
      if (state.firmSelection.firm === firm && state.firmSelection.year === yr && !state.firmSelection.month) {
        if (state.expandedFirmYears.has(key)) state.expandedFirmYears.delete(key);
        else state.expandedFirmYears.add(key);
      } else {
        state.expandedFirmYears.add(key);
      }
      state.expandedFirms.add(firm);
      state.firmSelection = { firm, year: yr, month: null, date: null };
      renderFirmsExplorer(container);
    });
  });

  container.querySelectorAll('[data-select-firm-month]').forEach(btn => {
    btn.addEventListener('click', () => {
      const [firm, yr, mFolder] = btn.getAttribute('data-select-firm-month').split('||');
      const mKey = `${firm}|${yr}|${mFolder}`;
      if (state.firmSelection.firm === firm && state.firmSelection.month === mFolder && !state.firmSelection.date) {
        if (state.expandedFirmMonths.has(mKey)) state.expandedFirmMonths.delete(mKey);
        else state.expandedFirmMonths.add(mKey);
      } else {
        state.expandedFirmMonths.add(mKey);
      }
      state.expandedFirms.add(firm);
      state.expandedFirmYears.add(`${firm}|${yr}`);
      state.firmSelection = { firm, year: yr, month: mFolder, date: null };
      renderFirmsExplorer(container);
    });
  });

  container.querySelectorAll('[data-select-firm-date]').forEach(btn => {
    btn.addEventListener('click', () => {
      const [firm, yr, mFolder, d] = btn.getAttribute('data-select-firm-date').split('||');
      state.expandedFirms.add(firm);
      state.expandedFirmYears.add(`${firm}|${yr}`);
      state.expandedFirmMonths.add(`${firm}|${yr}|${mFolder}`);
      state.firmSelection = { firm, year: yr, month: mFolder, date: d };
      renderFirmsExplorer(container);
    });
  });

  // Breadcrumb navigation
  container.querySelector('[data-fcrumb="root"]')?.addEventListener('click', () => {
    state.firmSelection = { firm: null, year: null, month: null, date: null };
    renderFirmsExplorer(container);
  });
  container.querySelector('[data-fcrumb="firm"]')?.addEventListener('click', () => {
    state.firmSelection = { firm: sel.firm, year: null, month: null, date: null };
    renderFirmsExplorer(container);
  });
  container.querySelector('[data-fcrumb="year"]')?.addEventListener('click', () => {
    state.firmSelection = { firm: sel.firm, year: sel.year, month: null, date: null };
    renderFirmsExplorer(container);
  });
  container.querySelector('[data-fcrumb="month"]')?.addEventListener('click', () => {
    state.firmSelection = { firm: sel.firm, year: sel.year, month: sel.month, date: null };
    renderFirmsExplorer(container);
  });

  document.getElementById('firmAddBillBtn')?.addEventListener('click', () => {
    if (sel.firm) openBillFormModal(null, dateMode === 'bill' ? sel.date : null, sel.firm);
    else triggerOneTapQuickScan();
  });
  document.getElementById('firmEmptyScanBtn')?.addEventListener('click', triggerOneTapQuickScan);
  bindBillRowClicks(container);
}

// ---------- VIEW 3: All Bills ----------
function getFilteredBills() {
  const f = state.filters;
  const q = f.query.trim().toLowerCase();
  const todayStr = getTodayISO();

  let list = storage.bills.filter(b => {
    if (f.firm && f.firm !== 'all' && getBillFirm(b) !== f.firm) return false;
    if (f.dateBasis === 'overdue') {
      if (!b.dueDate || b.paid || b.dueDate > todayStr) return false;
    } else if (f.dateBasis === 'due' && f.month === 'all' && !b.dueDate) {
      return false;
    }

    const basisDate = f.dateBasis === 'entered'
      ? getBillEnteredDate(b)
      : ((f.dateBasis === 'due' || f.dateBasis === 'overdue') ? (b.dueDate || '') : (b.date || ''));

    if (f.category !== 'all' && b.category !== f.category) return false;
    if (f.month !== 'all' && !basisDate.startsWith(f.month)) return false;
    if (f.exactDate && basisDate !== f.exactDate) return false;
    if (q) {
      if (!getBillSearchHaystack(b).includes(q)) return false;
    }
    return true;
  });

  list = [...list].sort((a, b) => {
    switch (f.sort) {
      case 'date-asc': return (a.date || '').localeCompare(b.date || '');
      case 'due-asc': {
        if (!a.dueDate && !b.dueDate) return (b.date || '').localeCompare(a.date || '');
        if (!a.dueDate) return 1;
        if (!b.dueDate) return -1;
        return a.dueDate.localeCompare(b.dueDate);
      }
      case 'due-desc': {
        if (!a.dueDate && !b.dueDate) return (b.date || '').localeCompare(a.date || '');
        if (!a.dueDate) return 1;
        if (!b.dueDate) return -1;
        return b.dueDate.localeCompare(a.dueDate);
      }
      case 'entered-desc': return getBillEnteredDate(b).localeCompare(getBillEnteredDate(a)) || (b.createdAt || '').localeCompare(a.createdAt || '');
      case 'entered-asc': return getBillEnteredDate(a).localeCompare(getBillEnteredDate(b));
      case 'amount-desc': return (Number(b.amount) || 0) - (Number(a.amount) || 0);
      case 'amount-asc': return (Number(a.amount) || 0) - (Number(b.amount) || 0);
      default: return (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || '');
    }
  });
  return list;
}

function exportBillsToCsv(bills) {
  const headers = ['Billed Firm', 'Vendor', 'Bill Date', 'Due Date', 'Payment Status', 'Entered Date', 'Amount', 'Currency', 'Category', 'Notes', 'Drive Folder Path', 'Files'];
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = bills.map(b => [
    getBillFirm(b),
    b.vendor,
    b.date,
    b.dueDate || '',
    b.paid ? 'Paid' : (b.dueDate ? 'Unpaid' : ''),
    getBillEnteredDate(b),
    Number(b.amount || 0).toFixed(2),
    b.currency || state.settings.currency,
    getCategoryMeta(b.category).label,
    b.notes || '',
    b.folderPath || '',
    (b.files || []).map(f => f.name).join('; ')
  ].map(esc).join(','));

  const csv = [headers.map(esc).join(','), ...rows].join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `BillVault-Export-${getTodayISO()}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast(`Exported ${bills.length} bill(s) to CSV.`, 'success');
}

function renderAllBills(container) {
  if (checkGate(container)) return;

  const f = state.filters;
  const currency = state.settings.currency || 'INR';

  const monthSet = new Set(
    storage.bills
      .map(b => {
        const d = f.dateBasis === 'entered'
          ? getBillEnteredDate(b)
          : ((f.dateBasis === 'due' || f.dateBasis === 'overdue') ? (b.dueDate || '') : b.date);
        return (d || '').slice(0, 7);
      })
      .filter(x => x.length === 7)
  );
  const monthOpts = Array.from(monthSet).sort((a, b) => b.localeCompare(a));

  const knownFirms = getKnownFirms(storage.bills);
  const filtered = getFilteredBills();
  const sum = filtered.reduce((s, b) => s + (Number(b.amount) || 0), 0);

  container.innerHTML = `
    <div class="filters-bar">
      <input class="input" type="search" id="billSearchInput" placeholder="Search firm, vendor, notes, dates..." value="${escapeHtml(f.query)}" />
      <select class="select" id="billFirmFilter" title="Filter by Billed Firm">
        <option value="all">🏢 All Firms</option>
        ${knownFirms.map(fn => `<option value="${escapeHtml(fn)}" ${f.firm === fn ? 'selected' : ''}>🏢 ${escapeHtml(fn)}</option>`).join('')}
      </select>
      <select class="select" id="billDateBasisFilter" title="Choose which date to filter by">
        <option value="bill" ${f.dateBasis === 'bill' ? 'selected' : ''}>🧾 Filter: Bill Date</option>
        <option value="due" ${f.dateBasis === 'due' ? 'selected' : ''}>⏰ Filter: Has Due Date</option>
        <option value="overdue" ${f.dateBasis === 'overdue' ? 'selected' : ''}>⚠️ Filter: Overdue Only</option>
        <option value="entered" ${f.dateBasis === 'entered' ? 'selected' : ''}>📥 Filter: Entered Date</option>
      </select>
      <select class="select" id="billMonthFilter">
        <option value="all">All Months</option>
        ${monthOpts.map(m => {
          const [yr, mm] = m.split('-');
          const lbl = `${MONTH_NAMES[parseInt(mm, 10) - 1]} ${yr}`;
          return `<option value="${m}" ${f.month === m ? 'selected' : ''}>${lbl}</option>`;
        }).join('')}
      </select>
      <select class="select" id="billCatFilter">
        <option value="all">All Categories</option>
        ${CATEGORIES.map(c => `<option value="${c.id}" ${f.category === c.id ? 'selected' : ''}>${c.icon} ${c.label}</option>`).join('')}
      </select>
      <select class="select" id="billSortFilter">
        <option value="date-desc" ${f.sort === 'date-desc' ? 'selected' : ''}>Bill Date: Newest</option>
        <option value="date-asc" ${f.sort === 'date-asc' ? 'selected' : ''}>Bill Date: Oldest</option>
        <option value="due-asc" ${f.sort === 'due-asc' ? 'selected' : ''}>Due Date: Soonest First</option>
        <option value="due-desc" ${f.sort === 'due-desc' ? 'selected' : ''}>Due Date: Latest First</option>
        <option value="entered-desc" ${f.sort === 'entered-desc' ? 'selected' : ''}>Entered Date: Newest</option>
        <option value="entered-asc" ${f.sort === 'entered-asc' ? 'selected' : ''}>Entered Date: Oldest</option>
        <option value="amount-desc" ${f.sort === 'amount-desc' ? 'selected' : ''}>Amount: High → Low</option>
        <option value="amount-asc" ${f.sort === 'amount-asc' ? 'selected' : ''}>Amount: Low → High</option>
      </select>
      <button class="btn" id="exportCsvBtn" type="button" ${filtered.length === 0 ? 'disabled' : ''}>⬇ CSV</button>
    </div>

    <div class="summary-strip">
      <span>Showing <strong>${filtered.length}</strong> of ${storage.bills.length} bills</span>
      <span class="tabular">Filtered Total: <strong style="color:var(--primary-text);">${escapeHtml(formatMoney(sum, currency))}</strong></span>
    </div>

    <div id="allBillsListArea">
      ${filtered.length > 0
        ? `<div class="bill-list">${filtered.map(renderBillRowHtml).join('')}</div>`
        : `<div class="empty-state card">
            <div class="empty-icon">🔍</div>
            <div class="empty-title">${storage.bills.length === 0 ? 'No bills stored yet' : 'No matching bills found'}</div>
            <p>${storage.bills.length === 0
              ? (storage.isAdmin() ? 'Scan your first bill image to upload it into Google Drive.' : 'Bills uploaded by an Admin will appear here.')
              : 'Try clearing your search or category filter.'}</p>
          </div>`}
    </div>
  `;

  let searchDebounceTimer = null;
  document.getElementById('billSearchInput').addEventListener('input', (e) => {
    state.filters.query = e.target.value;
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => {
      const nextFiltered = getFilteredBills();
      const nextSum = nextFiltered.reduce((s, b) => s + (Number(b.amount) || 0), 0);
      const listArea = document.getElementById('allBillsListArea');
      const summary = container.querySelector('.summary-strip');
      if (summary) {
        summary.innerHTML = `
          <span>Showing <strong>${nextFiltered.length}</strong> of ${storage.bills.length} bills</span>
          <span class="tabular">Filtered Total: <strong style="color:var(--primary-text);">${escapeHtml(formatMoney(nextSum, currency))}</strong></span>
        `;
      }
      if (listArea) {
        listArea.innerHTML = nextFiltered.length > 0
          ? `<div class="bill-list">${nextFiltered.map(renderBillRowHtml).join('')}</div>`
          : `<div class="empty-state card"><div class="empty-icon">🔍</div><div class="empty-title">No matching bills found</div></div>`;
      }
      const csvBtn = document.getElementById('exportCsvBtn');
      if (csvBtn) csvBtn.disabled = nextFiltered.length === 0;
    }, 90);
  });

  document.getElementById('billFirmFilter').addEventListener('change', (e) => {
    state.filters.firm = e.target.value;
    renderAllBills(container);
  });
  document.getElementById('billDateBasisFilter').addEventListener('change', (e) => {
    state.filters.dateBasis = e.target.value;
    state.filters.month = 'all';
    renderAllBills(container);
  });
  document.getElementById('billCatFilter').addEventListener('change', (e) => {
    state.filters.category = e.target.value;
    renderAllBills(container);
  });
  document.getElementById('billMonthFilter').addEventListener('change', (e) => {
    state.filters.month = e.target.value;
    renderAllBills(container);
  });
  document.getElementById('billSortFilter').addEventListener('change', (e) => {
    state.filters.sort = e.target.value;
    renderAllBills(container);
  });
  document.getElementById('exportCsvBtn').addEventListener('click', () => exportBillsToCsv(getFilteredBills()));

  bindBillRowClicks(container);
}

// ---------- VIEW 4: Users & Roles Management (Admin Only) ----------
function formatLastLogin(isoStr) {
  if (!isoStr) return 'Never signed in';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return 'Recently';
  try {
    return d.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  } catch {
    return isoStr.slice(0, 16).replace('T', ' ');
  }
}

function openUserEditModal(user) {
  if (!storage.isAdmin() || !user) return;
  state.editingUser = user;
  const me = storage.getCurrentUser();
  const isSelf = me && me.id === user.id;

  document.getElementById('userEditModalTitle').textContent = `Edit ${user.displayName}`;
  document.getElementById('userEditUsernameSub').textContent = `@${user.username}${isSelf ? ' (Your Account)' : ''}`;
  document.getElementById('editUserIdInput').value = user.id;
  document.getElementById('editUserDisplayNameInput').value = user.displayName || user.username;
  document.getElementById('editUserRoleSelect').value = user.role === 'admin' ? 'admin' : 'user';
  document.getElementById('editUserRoleSelect').disabled = Boolean(isSelf);
  document.getElementById('editUserActiveInput').checked = user.active !== false;
  document.getElementById('editUserActiveInput').disabled = Boolean(isSelf);
  document.getElementById('editUserPasswordInput').value = '';
  document.getElementById('saveUserEditBtn').disabled = false;
  document.getElementById('saveUserEditBtn').textContent = 'Save Changes';
  document.getElementById('userEditModal').classList.add('open');
}

function closeUserEditModal() {
  state.editingUser = null;
  document.getElementById('userEditModal')?.classList.remove('open');
}

async function handleUserEditSubmit(e) {
  e.preventDefault();
  if (!storage.isAdmin() || !state.editingUser) return;
  const saveBtn = document.getElementById('saveUserEditBtn');
  const id = document.getElementById('editUserIdInput').value;
  const displayName = document.getElementById('editUserDisplayNameInput').value.trim();
  const role = document.getElementById('editUserRoleSelect').value;
  const active = document.getElementById('editUserActiveInput').checked;
  const password = document.getElementById('editUserPasswordInput').value;

  saveBtn.disabled = true;
  saveBtn.textContent = 'Saving...';

  try {
    const me = storage.getCurrentUser();
    const isSelf = me && me.id === id;
    const payload = { id, displayName };
    if (!isSelf) {
      payload.role = role;
      payload.active = active;
    }
    if (password) payload.password = password;

    const updated = await storage.updateUser(payload);
    closeUserEditModal();
    updateChrome();
    renderCurrentView();
    showToast(`Updated "${updated.displayName}" (@${updated.username}).`, 'success');
  } catch (err) {
    showToast(err.message || 'Could not update user.', 'error');
    saveBtn.disabled = false;
    saveBtn.textContent = 'Save Changes';
  }
}

function renderUsers(container) {
  if (checkGate(container)) return;
  if (!storage.isAdmin()) {
    navigateTo('overview');
    return;
  }

  if (!state.usersLoaded && !state.usersLoading) {
    state.usersLoading = true;
    container.innerHTML = `
      <div class="card" style="max-width:440px;margin:36px auto;text-align:center;padding:34px 22px;">
        <div style="display:inline-flex;align-items:center;gap:10px;font-weight:600;color:var(--text-secondary);">
          <span class="spinner"></span>
          Loading user accounts...
        </div>
      </div>
    `;
    storage.loadUsers({ forceRefresh: true })
      .then(() => {
        state.usersLoaded = true;
        state.usersLoading = false;
        updateChrome();
        if (state.view === 'users') renderUsers(container);
      })
      .catch((err) => {
        state.usersLoading = false;
        showToast(err.message || 'Could not load users.', 'error');
        if (state.view === 'users') {
          container.innerHTML = `
            <div class="card" style="max-width:480px;margin:32px auto;text-align:center;padding:28px;">
              <p style="color:var(--danger);margin-top:0;">${escapeHtml(err.message || 'Failed to load users.')}</p>
              <button class="btn btn-primary" id="retryLoadUsersBtn" type="button">Retry</button>
            </div>
          `;
          container.querySelector('#retryLoadUsersBtn')?.addEventListener('click', () => renderUsers(container));
        }
      });
    return;
  }

  const users = storage.users || [];
  const me = storage.getCurrentUser();
  const adminCount = users.filter(u => u.role === 'admin' && u.active !== false).length;
  const viewerCount = users.filter(u => u.role !== 'admin' && u.active !== false).length;
  const disabledCount = users.filter(u => u.active === false).length;

  container.innerHTML = `
    <div class="kpi-grid" style="grid-template-columns:repeat(auto-fit,minmax(160px,1fr));">
      <div class="kpi-card">
        <div class="kpi-label"><span>Total Accounts</span><span>👥</span></div>
        <div class="kpi-value tabular">${users.length}</div>
        <div class="kpi-sub">${disabledCount > 0 ? `${disabledCount} disabled` : 'All accounts active'}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label"><span>Admins</span><span>🛡️</span></div>
        <div class="kpi-value tabular">${adminCount}</div>
        <div class="kpi-sub">Can add, edit &amp; delete bills</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label"><span>View-Only Users</span><span>👁️</span></div>
        <div class="kpi-value tabular">${viewerCount}</div>
        <div class="kpi-sub">Can view bills &amp; download receipts</div>
      </div>
    </div>

    <div class="users-layout">
      <section class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Add New User</h2>
            <div class="card-subtitle">Create a login for staff, doctor, or accountant</div>
          </div>
        </div>
        <form id="createUserForm" style="display:flex;flex-direction:column;gap:12px;">
          <div class="form-field">
            <label class="form-label" for="newUserDisplayName">Display Name *</label>
            <input class="input" type="text" id="newUserDisplayName" placeholder="e.g. Front Desk / Dr. Sharma" maxlength="64" required />
          </div>
          <div class="form-field">
            <label class="form-label" for="newUserUsername">Username *</label>
            <input class="input" type="text" id="newUserUsername" placeholder="e.g. staff1" autocomplete="off" autocapitalize="none" spellcheck="false" minlength="2" maxlength="32" required />
          </div>
          <div class="form-field">
            <label class="form-label" for="newUserPassword">Password * (min 4 characters)</label>
            <div class="password-wrap">
              <input class="input" type="password" id="newUserPassword" placeholder="Set initial password" autocomplete="new-password" minlength="4" maxlength="128" required />
              <button class="password-toggle-btn" type="button" data-toggle-pwd="newUserPassword" aria-label="Show password">👁️</button>
            </div>
          </div>
          <div class="form-field">
            <label class="form-label" for="newUserRole">Role &amp; Permissions *</label>
            <select class="select" id="newUserRole">
              <option value="user" selected>👁️ User — View Bills Only</option>
              <option value="admin">🛡️ Admin — Add, Edit, Delete Bills &amp; Manage Users</option>
            </select>
          </div>
          <button class="btn btn-primary" id="createUserSubmitBtn" type="submit" style="margin-top:4px;">+ Create Account</button>
        </form>
      </section>

      <section class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Active &amp; Team Accounts</h2>
            <div class="card-subtitle">Changes apply immediately across all devices</div>
          </div>
          <button class="btn btn-sm" id="refreshUsersBtn" type="button">🔄 Refresh</button>
        </div>

        <div class="user-directory-list">
          ${users.map(u => {
            const isSelf = me && me.id === u.id;
            const isUAdmin = u.role === 'admin';
            const isActive = u.active !== false;
            const initial = (u.displayName || u.username || '?').trim().charAt(0).toUpperCase();
            return `
              <div class="user-card-row ${isActive ? '' : 'is-disabled'}">
                <div class="user-card-left">
                  <div class="user-avatar ${isUAdmin ? '' : 'viewer'}">${escapeHtml(initial)}</div>
                  <div class="user-info">
                    <div class="user-name-line">
                      <span class="user-display-name">${escapeHtml(u.displayName || u.username)}</span>
                      ${isSelf ? `<span class="firm-badge" style="font-size:10.5px;">You</span>` : ''}
                      <span class="role-pill ${isUAdmin ? 'admin' : 'user'}">${isUAdmin ? '🛡️ Admin' : '👁️ View Only'}</span>
                      <span class="status-pill ${isActive ? 'active' : 'disabled'}">${isActive ? 'Active' : 'Disabled'}</span>
                    </div>
                    <div class="user-meta-line">
                      <span class="mono">@${escapeHtml(u.username)}</span>
                      <span>·</span>
                      <span>Last login: ${escapeHtml(formatLastLogin(u.lastLoginAt))}</span>
                    </div>
                  </div>
                </div>
                <div class="user-actions-bar">
                  <button class="btn btn-sm" data-edit-user="${escapeHtml(u.id)}" type="button">Edit / Password</button>
                  ${!isSelf ? `
                    <button class="btn btn-sm" data-toggle-user-active="${escapeHtml(u.id)}" type="button">${isActive ? 'Disable' : 'Enable'}</button>
                    <button class="btn btn-sm btn-danger" data-delete-user="${escapeHtml(u.id)}" type="button">Delete</button>
                  ` : ''}
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </section>
    </div>
  `;

  bindPasswordToggles(container);

  container.querySelector('#refreshUsersBtn')?.addEventListener('click', async () => {
    try {
      await storage.loadUsers({ forceRefresh: true });
      updateChrome();
      renderUsers(container);
      showToast('Refreshed user directory.', 'info');
    } catch (err) {
      showToast(err.message || 'Could not refresh users.', 'error');
    }
  });

  container.querySelector('#createUserForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = container.querySelector('#createUserSubmitBtn');
    const displayName = container.querySelector('#newUserDisplayName')?.value.trim() || '';
    const username = container.querySelector('#newUserUsername')?.value.trim() || '';
    const password = container.querySelector('#newUserPassword')?.value || '';
    const role = container.querySelector('#newUserRole')?.value || 'user';

    btn.disabled = true;
    btn.textContent = 'Creating...';
    try {
      const created = await storage.createUser({ displayName, username, password, role });
      updateChrome();
      renderUsers(container);
      showToast(`Created ${created.role === 'admin' ? 'Admin' : 'View-Only'} user "@${created.username}"!`, 'success');
    } catch (err) {
      showToast(err.message || 'Could not create user.', 'error');
      btn.disabled = false;
      btn.textContent = '+ Create Account';
    }
  });

  container.querySelectorAll('[data-edit-user]').forEach(btn => {
    btn.addEventListener('click', () => {
      const u = storage.users.find(x => x.id === btn.getAttribute('data-edit-user'));
      if (u) openUserEditModal(u);
    });
  });

  container.querySelectorAll('[data-toggle-user-active]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const u = storage.users.find(x => x.id === btn.getAttribute('data-toggle-user-active'));
      if (!u) return;
      const nextActive = u.active === false;
      btn.disabled = true;
      try {
        await storage.updateUser({ id: u.id, active: nextActive });
        updateChrome();
        renderUsers(container);
        showToast(nextActive ? `Re-enabled "@${u.username}".` : `Disabled "@${u.username}" and signed them out.`, 'info');
      } catch (err) {
        showToast(err.message || 'Could not update account status.', 'error');
        btn.disabled = false;
      }
    });
  });

  container.querySelectorAll('[data-delete-user]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const u = storage.users.find(x => x.id === btn.getAttribute('data-delete-user'));
      if (!u) return;
      if (!confirm(`Permanently delete user "${u.displayName}" (@${u.username})? They will be signed out immediately.`)) return;
      btn.disabled = true;
      try {
        await storage.deleteUser(u.id);
        updateChrome();
        renderUsers(container);
        showToast(`Deleted user "@${u.username}".`, 'info');
      } catch (err) {
        showToast(err.message || 'Could not delete user.', 'error');
        btn.disabled = false;
      }
    });
  });
}

// ---------- VIEW 5: Settings ----------
function renderSettings(container) {
  if (state.loading) {
    container.innerHTML = renderLoadingCardHtml();
    return;
  }
  if (!storage.configured) {
    container.innerHTML = renderGlobalSetupCardHtml();
    bindGlobalSetupCard(container);
    return;
  }
  if (storage.needsSetup) {
    container.innerHTML = renderFirstAdminSetupHtml();
    bindFirstAdminSetup(container);
    return;
  }
  if (!storage.isAuthenticated()) {
    container.innerHTML = renderLoginGateHtml();
    bindLoginGate(container);
    return;
  }

  const isDrive = storage.isDriveConnected();
  const isAdmin = storage.isAdmin();
  const currentUser = storage.getCurrentUser();
  const driveAccount = storage.getUser();

  container.innerHTML = `
    <div class="settings-grid">
      <div style="display:flex;flex-direction:column;gap:18px;">
        <section class="card">
          <div class="card-header">
            <div>
              <h2 class="card-title">My Account &amp; Security</h2>
              <div class="card-subtitle">Signed in as <strong>${escapeHtml(currentUser?.displayName || '')}</strong> (<span class="mono">@${escapeHtml(currentUser?.username || '')}</span>)</div>
            </div>
            <span class="role-pill ${isAdmin ? 'admin' : 'user'}">
              ${isAdmin ? '🛡️ Admin' : '👁️ View Only'}
            </span>
          </div>

          <div style="padding:11px 13px;border-radius:10px;background:var(--surface-subtle);font-size:13px;line-height:1.5;margin-bottom:14px;color:var(--text-secondary);">
            ${isAdmin
              ? '<strong>Admin Permissions:</strong> You can scan/add bills, edit bills, mark paid/unpaid, delete bills, configure Drive/AI, and manage users.'
              : '<strong>View-Only Permissions:</strong> You can browse all bills, preview/download receipts, export CSV, and turn on push notifications. Contact an Admin to add, edit, or delete bills.'}
          </div>

          <form id="changeOwnPasswordForm" class="form-grid" style="margin-bottom:14px;">
            <div class="form-field full">
              <label class="form-label" for="ownCurrentPassword">Current Password</label>
              <input class="input" type="password" id="ownCurrentPassword" autocomplete="current-password" required />
            </div>
            <div class="form-field">
              <label class="form-label" for="ownNewPassword">New Password (min 4 chars)</label>
              <input class="input" type="password" id="ownNewPassword" minlength="4" maxlength="128" autocomplete="new-password" required />
            </div>
            <div class="form-field">
              <label class="form-label" for="ownConfirmPassword">Confirm New Password</label>
              <input class="input" type="password" id="ownConfirmPassword" minlength="4" maxlength="128" autocomplete="new-password" required />
            </div>
            <div class="form-field full" style="display:flex;gap:10px;flex-wrap:wrap;">
              <button class="btn btn-primary" id="changeOwnPwdBtn" type="submit">Update My Password</button>
              <button class="btn btn-danger" id="settingsSignOutBtn" type="button" style="margin-left:auto;">Sign Out</button>
            </div>
          </form>

          <div class="upload-progress-bar" id="settingsProgress">
            <span class="spinner"></span>
            <span id="settingsProgressText">Working...</span>
          </div>
        </section>

        ${isAdmin ? `
          <section class="card">
            <div class="card-header">
              <div>
                <h2 class="card-title">Users &amp; Role Access</h2>
                <div class="card-subtitle">Add or remove Admin &amp; View-Only User logins</div>
              </div>
              <span class="nav-badge" style="font-size:12px;">${storage.userCount || storage.users.length || '—'} user(s)</span>
            </div>
            <p style="font-size:13.5px;color:var(--text-secondary);margin-top:0;">
              Create accounts for team members who should only <strong>view bills</strong>, or grant <strong>Admin</strong> access to add and delete bills.
            </p>
            <button class="btn btn-primary" id="settingsOpenUsersBtn" type="button">👥 Manage Users &amp; Roles →</button>
          </section>
        ` : ''}

        <section class="card">
          <div class="card-header">
            <div>
              <h2 class="card-title">${isAdmin ? 'Smart Bill Scanner &amp; Preferences' : 'Display Preferences'}</h2>
              <div class="card-subtitle">Currency, appearance, and app installation</div>
            </div>
          </div>

          <div class="form-grid">
            <div class="form-field">
              <label class="form-label" for="prefCurrencySelect">Default Currency</label>
              <select class="select" id="prefCurrencySelect">
                ${CURRENCIES.map(c => `<option value="${c.code}" ${state.settings.currency === c.code ? 'selected' : ''}>${c.label}</option>`).join('')}
              </select>
            </div>
            <div class="form-field">
              <label class="form-label" for="prefThemeSelect">Theme</label>
              <select class="select" id="prefThemeSelect">
                <option value="light" ${state.settings.theme !== 'dark' ? 'selected' : ''}>Light</option>
                <option value="dark" ${state.settings.theme === 'dark' ? 'selected' : ''}>Dark</option>
              </select>
            </div>
            ${isAdmin ? `
              <div class="form-field full">
                <label style="display:flex;align-items:center;gap:10px;cursor:pointer;font-size:13.5px;padding:8px 10px;border-radius:8px;background:var(--surface-subtle);">
                  <input type="checkbox" id="prefAutoUploadCheck" ${state.settings.autoUploadAfterScan ? 'checked' : ''} style="width:17px;height:17px;accent-color:var(--primary);" />
                  <span>
                    <strong>Zero-Tap Auto-Upload after Scan</strong>
                    <span style="display:block;font-size:12px;color:var(--text-muted);">Automatically upload scanned bills to Google Drive as soon as details are detected</span>
                  </span>
                </label>
              </div>
            ` : ''}
          </div>

          ${state.deferredInstallPrompt ? `
            <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:16px;">
              <button class="btn btn-primary" id="installPwaBtn" type="button">📲 Install BillVault App</button>
            </div>
          ` : ''}
        </section>
      </div>

      <div style="display:flex;flex-direction:column;gap:18px;">
        <section class="card">
          <div class="card-header">
            <div>
              <h2 class="card-title">Due-Bill Push Notifications</h2>
              <div class="card-subtitle">5-Day Advance (12:00 PM) + Due-Day Hourly (10 AM–EOD)</div>
            </div>
            <span class="pill-badge ${state.pushSubscribed ? 'drive' : 'local'}">
              <span class="status-dot ${state.pushSubscribed ? 'drive' : 'local'}"></span>
              ${state.pushSubscribed ? 'Armed on This Device' : 'Not Enabled Here'}
            </span>
          </div>
          <ul style="font-size:13px;color:var(--text-secondary);line-height:1.6;padding-left:18px;margin:0 0 14px;">
            <li><strong>5 Days Prior:</strong> Daily notification at <strong>12:00 Noon</strong> for unpaid bills due within 1–5 days.</li>
            <li><strong>On Due Date (&amp; Overdue):</strong> Aggressive hourly notifications <strong>every hour from 10:00 AM to EOD (10:00 PM)</strong> until marked Paid.</li>
          </ul>
          <div style="display:flex;gap:10px;flex-wrap:wrap;">
            <button class="btn btn-primary" id="settingsEnablePushBtn" type="button">
              ${state.pushSubscribed ? '🔄 Refresh Push Subscription' : '🔔 Enable Push on This Device'}
            </button>
            <button class="btn" id="settingsTestPushBtn" type="button">🔊 Test Push &amp; Alert Chime</button>
          </div>
        </section>

        ${isAdmin ? `
          <section class="card">
            <div class="card-header">
              <div>
                <h2 class="card-title">Global Google Drive Status</h2>
                <div class="card-subtitle">Admin-only Drive storage &amp; index management</div>
              </div>
              <span class="pill-badge ${isDrive ? 'drive' : 'local'}">
                <span class="status-dot ${isDrive ? 'drive' : 'local'}"></span>
                ${isDrive ? 'Connected Globally' : 'Setup Needed'}
              </span>
            </div>

            <div style="padding:12px 14px;border-radius:10px;background:var(--primary-light);border:1px solid var(--primary-border);margin-bottom:16px;font-size:13.5px;line-height:1.55;">
              <div><strong>Global Account:</strong> ${escapeHtml(driveAccount?.name || 'Google Drive')} ${driveAccount?.email ? `(${escapeHtml(driveAccount.email)})` : ''}</div>
              <div><strong>Folder format:</strong> <span class="mono">${escapeHtml(storage.rootFolderName)}/&lt;Billed Firm&gt;/YYYY/MM-Month/YYYY-MM-DD/</span></div>
            </div>
            <div style="display:flex;gap:10px;flex-wrap:wrap;">
              ${storage.rootFolderId ? `<a class="btn btn-primary" href="https://drive.google.com/drive/folders/${encodeURIComponent(storage.rootFolderId)}" target="_blank" rel="noopener">Open Bills Folder in Drive ↗</a>` : ''}
              <button class="btn" id="rebuildIndexBtn" type="button">🔄 Rebuild Drive Index</button>
            </div>
          </section>

          <section class="card">
            <div class="card-header">
              <div>
                <h2 class="card-title">Gemini 3 AI Bill Vision (Global)</h2>
                <div class="card-subtitle">High-accuracy accountant-grade invoice &amp; receipt reader</div>
              </div>
              <span class="pill-badge ${storage.aiVisionConfigured ? 'drive' : 'local'}">
                <span class="status-dot ${storage.aiVisionConfigured ? 'drive' : 'local'}"></span>
                ${storage.aiVisionConfigured ? `Active (${escapeHtml(storage.aiModel || 'Gemini 3')})` : 'Key Needed'}
              </span>
            </div>
            <p style="font-size:13.5px;color:var(--text-secondary);line-height:1.55;margin-top:0;">
              ${storage.aiVisionConfigured
                ? '<strong>Gemini 3 AI Vision is active globally across all Admin devices!</strong>'
                : 'Paste your free Gemini API key once below (from <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener" style="color:var(--primary);font-weight:600;">aistudio.google.com/apikey</a>). It saves privately inside your Google Drive — <strong>no Vercel redeploy needed!</strong>'}
            </p>

            <div class="form-grid">
              <div class="form-field full">
                <label class="form-label" for="settingsGeminiKeyInput">Global Gemini API Key ${storage.aiVisionConfigured ? '(leave blank to keep existing key, or paste new key)' : '*'}</label>
                <input class="input mono" type="password" id="settingsGeminiKeyInput" placeholder="AIzaSy..." />
              </div>
              <div class="form-field full">
                <label class="form-label" for="settingsAiPrecisionSelect">AI Vision Model Tier</label>
                <select class="select" id="settingsAiPrecisionSelect">
                  <option value="high" ${storage.aiPrecisionMode !== 'pro' ? 'selected' : ''}>⚡ Gemini 3.8 Flash (Recommended — Fast Frontier Vision)</option>
                  <option value="pro" ${storage.aiPrecisionMode === 'pro' ? 'selected' : ''}>🧠 Gemini 3.1 Pro (Maximum Deep Reasoning for Complex/Handwritten Bills)</option>
                </select>
              </div>
            </div>

            <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:14px;">
              <button class="btn btn-primary" id="saveGlobalAiConfigBtn" type="button">
                ${storage.aiVisionConfigured ? 'Update Global AI Settings' : 'Verify & Activate AI Vision Globally'}
              </button>
            </div>
          </section>
        ` : ''}
      </div>
    </div>
  `;

  const setProgress = (visible, msg = '') => {
    const bar = document.getElementById('settingsProgress');
    const txt = document.getElementById('settingsProgressText');
    if (bar) bar.classList.toggle('visible', visible);
    if (txt) txt.textContent = msg;
  };

  document.getElementById('settingsSignOutBtn')?.addEventListener('click', handleSignOut);
  document.getElementById('settingsOpenUsersBtn')?.addEventListener('click', () => navigateTo('users'));

  document.getElementById('changeOwnPasswordForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const curPwd = document.getElementById('ownCurrentPassword')?.value || '';
    const newPwd = document.getElementById('ownNewPassword')?.value || '';
    const confPwd = document.getElementById('ownConfirmPassword')?.value || '';
    if (newPwd !== confPwd) {
      showToast('New passwords do not match.', 'error');
      return;
    }
    const btn = document.getElementById('changeOwnPwdBtn');
    btn.disabled = true;
    btn.textContent = 'Updating...';
    try {
      await storage.changeMyPassword({ currentPassword: curPwd, newPassword: newPwd });
      document.getElementById('ownCurrentPassword').value = '';
      document.getElementById('ownNewPassword').value = '';
      document.getElementById('ownConfirmPassword').value = '';
      showToast('Password updated! Any other devices were signed out for safety.', 'success');
    } catch (err) {
      showToast(err.message || 'Could not update password.', 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Update My Password';
    }
  });

  document.getElementById('rebuildIndexBtn')?.addEventListener('click', async () => {
    try {
      setProgress(true, 'Scanning Google Drive for BillVault files...');
      const total = await storage.rebuildDriveIndex();
      updateChrome();
      showToast(`Rebuilt index with ${total} bill(s) from Google Drive.`, 'success');
    } catch (err) {
      showToast(err.message || 'Failed to rebuild Drive index.', 'error');
    } finally {
      setProgress(false);
    }
  });

  document.getElementById('saveGlobalAiConfigBtn')?.addEventListener('click', async () => {
    const apiKey = document.getElementById('settingsGeminiKeyInput')?.value.trim() || '';
    const precisionMode = document.getElementById('settingsAiPrecisionSelect')?.value || 'high';
    if (!storage.aiVisionConfigured && !apiKey) {
      showToast('Please paste your Gemini API key (starts with AIzaSy...).', 'error');
      return;
    }
    try {
      setProgress(true, 'Verifying Gemini API key with Google AI...');
      const res = await storage.saveGlobalAiConfig({ apiKey, precisionMode });
      showToast(`Activated Gemini AI Vision globally (${res.verifiedModel})!`, 'success');
      renderSettings(container);
    } catch (err) {
      showToast(err.message || 'Could not verify Gemini API key.', 'error');
    } finally {
      setProgress(false);
    }
  });

  document.getElementById('prefCurrencySelect')?.addEventListener('change', (e) => {
    state.settings.currency = e.target.value;
    saveSettings(state.settings);
    storage.updateSettings(state.settings);
    showToast(`Default currency set to ${e.target.value}.`, 'success');
  });

  document.getElementById('prefThemeSelect')?.addEventListener('change', (e) => {
    state.settings.theme = e.target.value;
    saveSettings(state.settings);
    applyTheme(state.settings.theme);
  });

  document.getElementById('prefAutoUploadCheck')?.addEventListener('change', (e) => {
    state.settings.autoUploadAfterScan = e.target.checked;
    saveSettings(state.settings);
    showToast(
      e.target.checked
        ? 'Zero-tap Auto-Upload enabled!'
        : 'Auto-Upload disabled (you can review auto-filled details before uploading).',
      'info'
    );
  });

  document.getElementById('installPwaBtn')?.addEventListener('click', async () => {
    if (!state.deferredInstallPrompt) return;
    state.deferredInstallPrompt.prompt();
    const { outcome } = await state.deferredInstallPrompt.userChoice;
    state.deferredInstallPrompt = null;
    if (outcome === 'accepted') showToast('BillVault installed!', 'success');
    renderSettings(container);
  });

  document.getElementById('settingsEnablePushBtn')?.addEventListener('click', async () => {
    try {
      setProgress(true, 'Enabling background due-bill push notifications...');
      const res = await storage.subscribeDeviceToPush();
      state.pushSubscribed = true;
      state.pushSubscriberCount = res.subscriberCount;
      showToast(`Push notifications armed! (${res.subscriberCount} device(s) subscribed)`, 'success');
      renderSettings(container);
    } catch (err) {
      showToast(err.message || 'Could not enable push notifications.', 'error');
    } finally {
      setProgress(false);
    }
  });

  document.getElementById('settingsTestPushBtn')?.addEventListener('click', async () => {
    playUrgentAlertChime(true);
    try {
      setProgress(true, 'Sending test push notification...');
      if (!state.pushSubscribed) {
        await storage.subscribeDeviceToPush();
        state.pushSubscribed = true;
      }
      const res = await storage.sendTestPush();
      showToast(`Sent test push alert to ${res.sent || 1} device(s)!`, 'success');
      renderSettings(container);
    } catch (err) {
      showToast(err.message || 'Test notification failed.', 'error');
    } finally {
      setProgress(false);
    }
  });
}

function renderCurrentView() {
  renderGlobalAlertCenter();
  const container = document.getElementById('viewContainer');
  if (!container) return;
  switch (state.view) {
    case 'folders':
      renderDateFolders(container);
      break;
    case 'firms':
      renderFirmsExplorer(container);
      break;
    case 'bills':
      renderAllBills(container);
      break;
    case 'users':
      renderUsers(container);
      break;
    case 'settings':
      renderSettings(container);
      break;
    default:
      renderOverview(container);
  }
}

// ---------- Add / Edit Bill Modal + Smart Auto-Detect ----------
function populateFormSelects() {
  const catSel = document.getElementById('billCategoryInput');
  catSel.innerHTML = CATEGORIES.map(c => `<option value="${c.id}">${c.icon} ${c.label}</option>`).join('');
  const curSel = document.getElementById('billCurrencyInput');
  curSel.innerHTML = CURRENCIES.map(c => `<option value="${c.code}">${c.label}</option>`).join('');
}

function updateDrivePathPreview() {
  const dateVal = document.getElementById('billDateInput').value || getTodayISO();
  const firmVal = document.getElementById('billFirmInput')?.value || 'General';
  const seg = getDateFolderSegments(dateVal, storage.rootFolderName || 'Bills', firmVal);
  document.getElementById('drivePathText').textContent = `Drive Folder: ${seg.pathString}/`;
}

function populateKnownFirmsDatalist() {
  const dl = document.getElementById('knownFirmsList');
  if (!dl) return;
  const firms = getKnownFirms(storage.bills);
  dl.innerHTML = firms.map(f => `<option value="${escapeHtml(f)}"></option>`).join('');
}

function setScanBanner(mode, message = '') {
  const banner = document.getElementById('scanStatusBanner');
  const spinner = document.getElementById('scanSpinner');
  const textEl = document.getElementById('scanStatusText');
  const rescanBtn = document.getElementById('rescanBillBtn');
  if (!banner) return;

  if (mode === 'hidden') {
    banner.className = 'scan-status-banner';
    rescanBtn.style.display = 'none';
    return;
  }
  if (mode === 'scanning') {
    banner.className = 'scan-status-banner visible';
    spinner.style.display = 'inline-block';
    textEl.textContent = message || 'Reading bill with Gemini 3 AI Vision...';
    rescanBtn.style.display = 'none';
    return;
  }
  if (mode === 'error') {
    banner.className = 'scan-status-banner visible error';
    spinner.style.display = 'none';
    textEl.textContent = message || 'AI Vision scan failed.';
    rescanBtn.style.display = state.pendingNewFiles.length > 0 ? 'inline-flex' : 'none';
    return;
  }
  if (mode === 'done') {
    banner.className = 'scan-status-banner visible done';
    spinner.style.display = 'none';
    textEl.textContent = message || '✨ Auto-filled with Gemini 3 AI Vision';
    rescanBtn.style.display = state.pendingNewFiles.length > 0 ? 'inline-flex' : 'none';
  }
}

function syncInlineAiSetupVisibility() {
  const box = document.getElementById('inlineAiSetupBox');
  if (box) {
    box.style.display = storage.aiVisionConfigured ? 'none' : 'block';
  }
}

async function runAutoDetectOnFile(file, overwriteAll = true, fromQuickScan = false) {
  if (!file || state.scanning) return;
  if (!storage.aiVisionConfigured) {
    syncInlineAiSetupVisibility();
    setScanBanner('error', '⚠️ Paste your Gemini API key below once to activate accurate AI Bill Vision.');
    document.getElementById('inlineGeminiKeyInput')?.focus();
    return;
  }

  state.scanning = true;
  setScanBanner('scanning', '✨ Reading bill with Gemini 3 AI Vision...');

  try {
    const detected = await scanBillFile(
      file,
      state.settings.currency || 'INR',
      (statusMsg) => setScanBanner('scanning', `✨ ${statusMsg}`),
      getKnownFirms(storage.bills)
    );

    if (!document.getElementById('billFormModal').classList.contains('open')) {
      return;
    }

    const firmEl = document.getElementById('billFirmInput');
    const vendorEl = document.getElementById('billVendorInput');
    const dateEl = document.getElementById('billDateInput');
    const dueDateEl = document.getElementById('billDueDateInput');
    const amtEl = document.getElementById('billAmountInput');
    const curEl = document.getElementById('billCurrencyInput');
    const catEl = document.getElementById('billCategoryInput');
    const notesEl = document.getElementById('billNotesInput');

    if (detected.firm && firmEl && (overwriteAll || !firmEl.value.trim())) {
      firmEl.value = detected.firm;
      updateDrivePathPreview();
    }

    if (detected.date && (overwriteAll || !dateEl.value)) {
      dateEl.value = detected.date;
      updateDrivePathPreview();
    }
    if (dueDateEl && (overwriteAll || !dueDateEl.value)) {
      dueDateEl.value = detected.dueDate || '';
    }
    if (detected.vendor && (overwriteAll || !vendorEl.value.trim())) {
      vendorEl.value = detected.vendor;
    }
    if (detected.amount > 0 && (overwriteAll || !amtEl.value)) {
      amtEl.value = Number(detected.amount).toFixed(2);
    }
    if (detected.currency && (overwriteAll || !curEl.value)) {
      curEl.value = detected.currency;
    }
    if (detected.category && (overwriteAll || catEl.value === 'groceries')) {
      catEl.value = detected.category;
    }
    if (detected.notes && (overwriteAll || !notesEl.value.trim())) {
      notesEl.value = detected.notes;
    }

    const secStr = detected.durationMs ? ` in ${(detected.durationMs / 1000).toFixed(1)}s` : '';
    setScanBanner('done', `✨ Verified & auto-filled${secStr} by ${detected.engine}`);

    if (fromQuickScan && state.settings.autoUploadAfterScan && vendorEl.value.trim() && Number(amtEl.value) > 0) {
      document.getElementById('billForm').requestSubmit();
    }
  } catch (err) {
    if (err.code === 'NO_GEMINI_KEY') {
      storage.aiVisionConfigured = false;
      syncInlineAiSetupVisibility();
    }
    setScanBanner('error', `⚠️ ${err.message || 'AI Vision could not read this bill.'}`);
  } finally {
    state.scanning = false;
  }
}

function renderFormFilePreviews() {
  const listEl = document.getElementById('formFilePreviewList');
  const existingFiles = (state.editingBill?.files || []).filter(
    f => !state.removedExistingFileIds.includes(f.id) && !state.removedExistingFileIds.includes(f.driveFileId)
  );

  const itemsHtml = [
    ...existingFiles.map(f => `
      <div class="file-thumb-card">
        <div class="file-thumb-media">
          <span style="font-size:32px;">${(f.mimeType || '').includes('pdf') ? '📄' : '🖼️'}</span>
        </div>
        <div class="file-thumb-info">
          <div class="file-thumb-name" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</div>
          <div style="color:var(--text-muted);">${formatFileSize(f.size)} · In Drive</div>
        </div>
        <button class="file-thumb-remove" type="button" data-remove-existing="${escapeHtml(f.driveFileId || f.id)}" title="Remove">✕</button>
      </div>
    `),
    ...state.pendingNewFiles.map((item, idx) => `
      <div class="file-thumb-card">
        <div class="file-thumb-media">
          ${item.previewUrl
            ? `<img src="${item.previewUrl}" alt="${escapeHtml(item.file.name)}" />`
            : `<span style="font-size:32px;">📄</span>`}
        </div>
        <div class="file-thumb-info">
          <div class="file-thumb-name" title="${escapeHtml(item.file.name)}">${escapeHtml(item.file.name)}</div>
          <div style="color:var(--text-muted);">${formatFileSize(item.file.size)} · New</div>
        </div>
        <button class="file-thumb-remove" type="button" data-remove-new="${idx}" title="Remove">✕</button>
      </div>
    `)
  ];

  listEl.innerHTML = itemsHtml.join('');

  listEl.querySelectorAll('[data-remove-existing]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.removedExistingFileIds.push(btn.getAttribute('data-remove-existing'));
      renderFormFilePreviews();
    });
  });
  listEl.querySelectorAll('[data-remove-new]').forEach(btn => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-remove-new'));
      const removed = state.pendingNewFiles.splice(idx, 1)[0];
      if (removed?.previewUrl) URL.revokeObjectURL(removed.previewUrl);
      if (state.pendingNewFiles.length === 0) setScanBanner('hidden');
      renderFormFilePreviews();
    });
  });
}

function addFilesToForm(fileList, autoScan = true, fromQuickScan = false) {
  const arr = Array.from(fileList || []);
  if (arr.length === 0) return;
  const wasEmpty = state.pendingNewFiles.length === 0 && !state.editingBill;

  for (const file of arr) {
    const isImage = (file.type || '').startsWith('image/');
    const previewUrl = isImage ? URL.createObjectURL(file) : null;
    state.pendingNewFiles.push({ file, previewUrl });
  }
  renderFormFilePreviews();

  if (autoScan && (wasEmpty || fromQuickScan)) {
    const vendorEmpty = !document.getElementById('billVendorInput').value.trim();
    runAutoDetectOnFile(arr[0], vendorEmpty || fromQuickScan, fromQuickScan);
  }
}

function openBillFormModal(bill = null, defaultDate = null, defaultFirm = null) {
  if (!storage.isAdmin()) {
    showToast('Admin access required to add or edit bills.', 'info');
    return;
  }
  if (!storage.isDriveConnected()) {
    showToast('Finish the one-time global Google Drive setup first.', 'info');
    navigateTo('settings');
    return;
  }

  state.editingBill = bill;
  state.pendingNewFiles.forEach(p => p.previewUrl && URL.revokeObjectURL(p.previewUrl));
  state.pendingNewFiles = [];
  state.removedExistingFileIds = [];
  populateKnownFirmsDatalist();

  document.getElementById('billModalTitle').textContent = bill ? 'Edit Bill' : 'Scan or Add Bill';
  document.getElementById('submitBillBtn').textContent = bill ? 'Update in Drive' : 'Upload to Google Drive';
  document.getElementById('billIdInput').value = bill?.id || '';
  document.getElementById('billFirmInput').value = bill ? getBillFirm(bill) : (defaultFirm || '');
  document.getElementById('billDateInput').value = bill?.date || defaultDate || getTodayISO();
  document.getElementById('billDueDateInput').value = bill?.dueDate || '';
  document.getElementById('billEnteredDateInput').value = bill ? getBillEnteredDate(bill) : getTodayISO();
  document.getElementById('billPaidInput').checked = Boolean(bill?.paid);
  document.getElementById('billCategoryInput').value = bill?.category || 'groceries';
  document.getElementById('billVendorInput').value = bill?.vendor || '';
  document.getElementById('billAmountInput').value = bill ? bill.amount : '';
  document.getElementById('billCurrencyInput').value = bill?.currency || state.settings.currency || 'INR';
  document.getElementById('billNotesInput').value = bill?.notes || '';
  document.getElementById('cameraFileInput').value = '';
  document.getElementById('galleryFileInput').value = '';
  document.getElementById('billSaveProgress').classList.remove('visible');
  document.getElementById('submitBillBtn').disabled = false;
  setScanBanner('hidden');
  syncInlineAiSetupVisibility();

  updateDrivePathPreview();
  renderFormFilePreviews();
  document.getElementById('billFormModal').classList.add('open');
}

function closeBillFormModal() {
  state.pendingNewFiles.forEach(p => p.previewUrl && URL.revokeObjectURL(p.previewUrl));
  state.pendingNewFiles = [];
  state.removedExistingFileIds = [];
  state.editingBill = null;
  state.scanning = false;
  setScanBanner('hidden');
  document.getElementById('billFormModal').classList.remove('open');
}

async function handleBillFormSubmit(e) {
  e.preventDefault();
  if (!storage.isAdmin()) {
    showToast('Admin access required to save bills.', 'error');
    return;
  }
  const submitBtn = document.getElementById('submitBillBtn');
  const progressBar = document.getElementById('billSaveProgress');
  const progressText = document.getElementById('billSaveProgressText');

  const billInput = {
    id: document.getElementById('billIdInput').value || undefined,
    firm: normalizeFirmName(document.getElementById('billFirmInput').value, getKnownFirms(storage.bills)),
    date: document.getElementById('billDateInput').value,
    dueDate: document.getElementById('billDueDateInput').value || '',
    paid: document.getElementById('billPaidInput').checked,
    enteredDate: document.getElementById('billEnteredDateInput').value || getTodayISO(),
    category: document.getElementById('billCategoryInput').value,
    vendor: document.getElementById('billVendorInput').value.trim(),
    amount: parseFloat(document.getElementById('billAmountInput').value) || 0,
    currency: document.getElementById('billCurrencyInput').value,
    notes: document.getElementById('billNotesInput').value.trim(),
    files: state.editingBill?.files || [],
    createdAt: state.editingBill?.createdAt
  };

  if (!billInput.date || !billInput.vendor) {
    showToast('Please enter both bill date and vendor/title.', 'error');
    return;
  }

  submitBtn.disabled = true;
  progressBar.classList.add('visible');
  progressText.textContent = 'Uploading bill to Google Drive...';

  try {
    const newFiles = state.pendingNewFiles.map(x => x.file);
    const saved = await storage.saveBill(
      billInput,
      newFiles,
      state.removedExistingFileIds,
      (msg) => { progressText.textContent = msg; }
    );

    const seg = getDateFolderSegments(saved.date, storage.rootFolderName || 'Bills', saved.firm);
    state.expandedYears.add(seg.year);
    state.expandedMonths.add(`${seg.year}/${seg.month}`);
    state.expandedFirms.add(saved.firm);
    state.expandedFirmYears.add(`${saved.firm}|${seg.year}`);
    state.expandedFirmMonths.add(`${saved.firm}|${seg.year}|${seg.month}`);

    closeBillFormModal();
    updateChrome();
    renderCurrentView();
    showToast(`Saved "${saved.vendor}" to Drive folder ${saved.folderPath}!`, 'success');
  } catch (err) {
    showToast(err.message || 'Failed to save bill to Google Drive.', 'error');
    submitBtn.disabled = false;
    progressBar.classList.remove('visible');
  }
}

// ---------- Bill Detail & Attachment Preview Modal ----------
async function openBillDetailModal(bill) {
  revokePreviewUrls();
  const cat = getCategoryMeta(bill.category);
  const isAdmin = storage.isAdmin();
  document.getElementById('detailModalTitle').textContent = bill.vendor;
  document.getElementById('detailFolderSubtitle').textContent = `📁 ${bill.folderPath}${bill.createdBy ? ` · Added by @${bill.createdBy}` : ''}`;

  const body = document.getElementById('billDetailBody');
  const footer = document.getElementById('billDetailFooter');
  const files = bill.files || [];

  const dueInfo = bill.dueDate || bill.paid ? getDueStatusInfo(bill.dueDate, Boolean(bill.paid)) : null;
  body.innerHTML = `
    <div class="detail-meta-grid" style="grid-template-columns:repeat(auto-fit,minmax(140px,1fr));">
      <div class="detail-stat">
        <div class="detail-stat-label">Amount</div>
        <div class="detail-stat-val tabular" style="color:var(--primary-text);font-size:17px;">${escapeHtml(formatMoney(bill.amount, bill.currency || state.settings.currency))}</div>
      </div>
      <div class="detail-stat">
        <div class="detail-stat-label">🏢 Billed Firm</div>
        <div class="detail-stat-val">${escapeHtml(getBillFirm(bill))}</div>
      </div>
      <div class="detail-stat">
        <div class="detail-stat-label">🧾 Bill Date (On Bill)</div>
        <div class="detail-stat-val">${escapeHtml(formatReadableDate(bill.date))}</div>
      </div>
      <div class="detail-stat">
        <div class="detail-stat-label">⏰ Due Date</div>
        <div class="detail-stat-val">${dueInfo ? `${dueInfo.icon} ${escapeHtml(dueInfo.formatted)}` : '<span style="color:var(--text-muted);font-weight:500;">None</span>'}</div>
      </div>
      <div class="detail-stat">
        <div class="detail-stat-label">📥 Entered Date (In App)</div>
        <div class="detail-stat-val">${escapeHtml(formatReadableDate(getBillEnteredDate(bill)))}</div>
      </div>
      <div class="detail-stat">
        <div class="detail-stat-label">Category</div>
        <div class="detail-stat-val">${cat.icon} ${escapeHtml(cat.label)}</div>
      </div>
    </div>

    ${bill.notes ? `
      <div style="margin-bottom:14px;padding:11px 13px;border-radius:10px;background:var(--surface-subtle);font-size:13.5px;line-height:1.5;">
        <div style="font-size:11.5px;color:var(--text-muted);margin-bottom:3px;">Notes</div>
        ${escapeHtml(bill.notes)}
      </div>
    ` : ''}

    ${files.length > 0 ? `
      ${files.length > 1 ? `
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;" id="fileTabBar">
          ${files.map((f, i) => `<button class="btn btn-sm ${i === 0 ? 'btn-primary' : ''}" data-file-idx="${i}" type="button">📎 ${escapeHtml(f.name)}</button>`).join('')}
        </div>
      ` : ''}
      <div class="preview-stage" id="detailPreviewStage">
        <div style="display:flex;align-items:center;gap:10px;color:var(--text-muted);">
          <span class="spinner"></span> Loading receipt preview from Google Drive...
        </div>
      </div>
      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;font-size:12.5px;color:var(--text-muted);" id="detailFileActions"></div>
    ` : `
      <div class="preview-stage" style="min-height:140px;color:var(--text-muted);">
        No receipt image or PDF attached to this bill.
      </div>
    `}
  `;

  footer.innerHTML = isAdmin
    ? `
      <button class="btn btn-danger" id="detailDeleteBtn" type="button" style="margin-right:auto;">Delete</button>
      ${bill.dueDate || bill.paid ? `<button class="btn ${bill.paid ? '' : 'btn-primary'}" id="detailTogglePaidBtn" type="button">${bill.paid ? '↩ Mark Unpaid' : '✅ Mark Paid'}</button>` : ''}
      ${bill.folderId ? `<a class="btn" href="https://drive.google.com/drive/folders/${encodeURIComponent(bill.folderId)}" target="_blank" rel="noopener">Open Date Folder ↗</a>` : ''}
      <button class="btn" id="detailEditBtn" type="button">Edit Bill</button>
      <button class="btn btn-primary" id="detailCloseOkBtn" type="button">Done</button>
    `
    : `
      <span class="role-pill user" style="margin-right:auto;">👁️ View-Only Access</span>
      <button class="btn btn-primary" id="detailCloseOkBtn" type="button">Done</button>
    `;

  document.getElementById('billDetailModal').classList.add('open');

  document.getElementById('detailCloseOkBtn')?.addEventListener('click', closeBillDetailModal);
  document.getElementById('detailTogglePaidBtn')?.addEventListener('click', async () => {
    closeBillDetailModal();
    await handleQuickMarkPaid(bill.id, !bill.paid);
  });
  document.getElementById('detailEditBtn')?.addEventListener('click', () => {
    closeBillDetailModal();
    openBillFormModal(bill);
  });
  document.getElementById('detailDeleteBtn')?.addEventListener('click', async (e) => {
    if (!confirm(`Delete bill "${bill.vendor}" (${bill.date})? Attached files will be moved to Google Drive Trash.`)) return;
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = 'Deleting...';
    try {
      await storage.deleteBill(bill.id);
      closeBillDetailModal();
      updateChrome();
      renderCurrentView();
      showToast(`Deleted "${bill.vendor}".`, 'info');
    } catch (err) {
      btn.disabled = false;
      btn.textContent = 'Delete';
      showToast(err.message || 'Failed to delete bill.', 'error');
    }
  });

  async function loadAttachment(idx) {
    const f = files[idx];
    if (!f) return;
    const stage = document.getElementById('detailPreviewStage');
    const actBar = document.getElementById('detailFileActions');
    stage.innerHTML = `<div style="display:flex;align-items:center;gap:10px;color:var(--text-muted);"><span class="spinner"></span> Loading ${escapeHtml(f.name)}...</div>`;

    try {
      const blob = await storage.getFileBlob(f);
      const url = URL.createObjectURL(blob);
      state.activePreviewUrls.push(url);
      const mime = f.mimeType || blob.type || '';

      if (mime.startsWith('image/')) {
        stage.innerHTML = `<img src="${url}" alt="${escapeHtml(f.name)}" />`;
      } else if (mime === 'application/pdf') {
        stage.innerHTML = `<iframe src="${url}" title="${escapeHtml(f.name)}"></iframe>`;
      } else {
        stage.innerHTML = `<div style="padding:24px;text-align:center;"><div style="font-size:36px;margin-bottom:8px;">📄</div><div>${escapeHtml(f.name)}</div></div>`;
      }

      actBar.innerHTML = `
        <span class="mono">${escapeHtml(f.name)} (${formatFileSize(f.size || blob.size)})</span>
        <div style="display:flex;gap:8px;">
          <a class="btn btn-sm" href="${url}" download="${escapeHtml(f.name)}">⬇ Download</a>
          ${isAdmin && f.webViewLink ? `<a class="btn btn-sm" href="${escapeHtml(f.webViewLink)}" target="_blank" rel="noopener">Open in Drive ↗</a>` : ''}
        </div>
      `;
    } catch (err) {
      stage.innerHTML = `<div style="color:var(--danger);padding:20px;text-align:center;">${escapeHtml(err.message || 'Could not load preview.')}</div>`;
    }
  }

  if (files.length > 0) {
    loadAttachment(0);
    body.querySelectorAll('[data-file-idx]').forEach(btn => {
      btn.addEventListener('click', () => {
        body.querySelectorAll('[data-file-idx]').forEach(b => b.classList.remove('btn-primary'));
        btn.classList.add('btn-primary');
        loadAttachment(Number(btn.getAttribute('data-file-idx')));
      });
    });
  }
}

function closeBillDetailModal() {
  revokePreviewUrls();
  document.getElementById('billDetailModal').classList.remove('open');
}

// ---------- Initialization ----------
function bindGlobalEvents() {
  // Delegated click & keyboard handler for all bill rows & inline Mark Paid buttons across all views
  const viewContainer = document.getElementById('viewContainer');
  if (viewContainer) {
    viewContainer.addEventListener('click', (e) => {
      const paidBtn = e.target.closest('[data-row-mark-paid]');
      if (paidBtn) {
        e.stopPropagation();
        handleQuickMarkPaid(paidBtn.getAttribute('data-row-mark-paid'), true);
        return;
      }
      const row = e.target.closest('.bill-row[data-bill-id]');
      if (row) {
        const id = row.getAttribute('data-bill-id');
        const bill = storage.bills.find(b => b.id === id);
        if (bill) openBillDetailModal(bill);
      }
    });
    viewContainer.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      if (e.target.closest('[data-row-mark-paid]')) return;
      const row = e.target.closest('.bill-row[data-bill-id]');
      if (row) {
        e.preventDefault();
        const id = row.getAttribute('data-bill-id');
        const bill = storage.bills.find(b => b.id === id);
        if (bill) openBillDetailModal(bill);
      }
    });
  }

  document.querySelectorAll('[data-view]').forEach(btn => {
    btn.addEventListener('click', () => navigateTo(btn.getAttribute('data-view')));
  });

  // 1-Tap Quick Scan buttons (Sidebar + Mobile FAB)
  document.getElementById('sidebarScanBillBtn')?.addEventListener('click', triggerOneTapQuickScan);
  document.getElementById('mobileScanBillBtn')?.addEventListener('click', triggerOneTapQuickScan);

  const handleQuickScanPicked = (e) => {
    if (!storage.isAdmin()) {
      e.target.value = '';
      return;
    }
    const files = e.target.files;
    if (!files || files.length === 0) return;
    openBillFormModal();
    addFilesToForm(files, true, true);
    e.target.value = '';
  };
  document.getElementById('quickScanCameraInput')?.addEventListener('change', handleQuickScanPicked);
  document.getElementById('quickScanFileInput')?.addEventListener('change', handleQuickScanPicked);

  // Manual entry button
  document.getElementById('sidebarAddBillBtn')?.addEventListener('click', () => openBillFormModal());

  // Re-scan button inside modal
  document.getElementById('rescanBillBtn')?.addEventListener('click', () => {
    if (state.pendingNewFiles.length > 0) {
      runAutoDetectOnFile(state.pendingNewFiles[0].file, true, false);
    }
  });

  // Inline 1-click Gemini API key activation inside modal
  document.getElementById('inlineSaveGeminiKeyBtn')?.addEventListener('click', async () => {
    const keyInput = document.getElementById('inlineGeminiKeyInput');
    const btn = document.getElementById('inlineSaveGeminiKeyBtn');
    const apiKey = keyInput?.value.trim() || '';
    if (!apiKey) {
      showToast('Please paste your Gemini API key (starts with AIzaSy...).', 'error');
      return;
    }
    btn.disabled = true;
    btn.textContent = 'Verifying...';
    try {
      const res = await storage.saveGlobalAiConfig({ apiKey, precisionMode: 'high' });
      keyInput.value = '';
      syncInlineAiSetupVisibility();
      showToast(`Gemini 3 AI Vision activated globally (${res.verifiedModel})!`, 'success');
      if (state.pendingNewFiles.length > 0) {
        runAutoDetectOnFile(state.pendingNewFiles[0].file, true, false);
      } else {
        setScanBanner('hidden');
      }
    } catch (err) {
      showToast(err.message || 'Invalid Gemini API key.', 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Activate & Scan';
    }
  });

  document.getElementById('themeToggleBtn')?.addEventListener('click', () => {
    state.settings.theme = state.settings.theme === 'dark' ? 'light' : 'dark';
    saveSettings(state.settings);
    applyTheme(state.settings.theme);
    const themeSel = document.getElementById('prefThemeSelect');
    if (themeSel) themeSel.value = state.settings.theme;
  });

  document.getElementById('topbarLogoutBtn')?.addEventListener('click', handleSignOut);
  document.getElementById('topbarUsersBtn')?.addEventListener('click', () => navigateTo('users'));
  document.getElementById('closeUserEditModalBtn')?.addEventListener('click', closeUserEditModal);
  document.getElementById('cancelUserEditModalBtn')?.addEventListener('click', closeUserEditModal);
  document.getElementById('userEditForm')?.addEventListener('submit', handleUserEditSubmit);
  document.getElementById('userEditModal')?.addEventListener('click', (e) => {
    if (e.target.id === 'userEditModal') closeUserEditModal();
  });

  document.getElementById('refreshBtn')?.addEventListener('click', async () => {
    if (state.syncing) return;
    try {
      state.syncing = true;
      updateChrome();
      await storage.loadBills({ forceRefresh: true });
      if (state.view === 'users' && storage.isAdmin()) {
        await storage.loadUsers({ forceRefresh: true });
        state.usersLoaded = true;
      }
      state.loading = false;
      state.syncing = false;
      updateChrome();
      renderCurrentView();
      showToast('Synced latest data from Google Drive.', 'info');
    } catch (err) {
      state.loading = false;
      state.syncing = false;
      updateChrome();
      renderCurrentView();
      showToast(err.message || 'Refresh failed.', 'error');
    }
  });

  document.getElementById('closeBillModalBtn')?.addEventListener('click', closeBillFormModal);
  document.getElementById('cancelBillModalBtn')?.addEventListener('click', closeBillFormModal);
  document.getElementById('billDateInput')?.addEventListener('change', updateDrivePathPreview);
  document.getElementById('billFirmInput')?.addEventListener('input', updateDrivePathPreview);
  document.getElementById('billForm')?.addEventListener('submit', handleBillFormSubmit);

  document.getElementById('cameraFileInput')?.addEventListener('change', (e) => {
    addFilesToForm(e.target.files, true, false);
    e.target.value = '';
  });
  document.getElementById('galleryFileInput')?.addEventListener('change', (e) => {
    addFilesToForm(e.target.files, true, false);
    e.target.value = '';
  });

  const dropZone = document.getElementById('uploadDropZone');
  if (dropZone) {
    ['dragenter', 'dragover'].forEach(evt => {
      dropZone.addEventListener(evt, (e) => {
        e.preventDefault();
        dropZone.classList.add('dragover');
      });
    });
    ['dragleave', 'drop'].forEach(evt => {
      dropZone.addEventListener(evt, (e) => {
        e.preventDefault();
        dropZone.classList.remove('dragover');
      });
    });
    dropZone.addEventListener('drop', (e) => {
      if (e.dataTransfer?.files?.length) {
        addFilesToForm(e.dataTransfer.files, true, false);
      }
    });
  }

  document.getElementById('closeDetailModalBtn')?.addEventListener('click', closeBillDetailModal);
  document.getElementById('closeUrgentModalBtn')?.addEventListener('click', () => {
    document.getElementById('urgentDueModal')?.classList.remove('open');
  });
  document.getElementById('snoozeUrgentModalBtn')?.addEventListener('click', () => {
    document.getElementById('urgentDueModal')?.classList.remove('open');
    showToast('Snoozed — hourly alert will remind you again next hour until marked Paid.', 'info');
  });

  document.getElementById('billFormModal')?.addEventListener('click', (e) => {
    if (e.target.id === 'billFormModal') closeBillFormModal();
  });
  document.getElementById('billDetailModal')?.addEventListener('click', (e) => {
    if (e.target.id === 'billDetailModal') closeBillDetailModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeBillFormModal();
      closeBillDetailModal();
      closeUserEditModal();
    }
  });

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    if (state.view === 'settings') renderCurrentView();
  });
}

async function init() {
  applyTheme(state.settings.theme);
  populateFormSelects();
  bindGlobalEvents();

  // Instant boot: hydrate cached Drive snapshot immediately (<20ms) while syncing fresh data in background
  const hydrated = storage.hydrateFromCache();
  if (hydrated) {
    state.loading = false;
    state.syncing = true;
    const todaySeg = getDateFolderSegments(getTodayISO(), storage.rootFolderName || 'Bills');
    state.expandedYears.add(todaySeg.year);
    state.expandedMonths.add(`${todaySeg.year}/${todaySeg.month}`);
  }

  updateChrome();
  renderCurrentView();

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  // Non-blocking push subscription check (never stalls initial bills render on SW activation)
  refreshLocalPushStatus().then(() => {
    renderGlobalAlertCenter();
    if (state.view === 'settings') renderCurrentView();
  });

  try {
    await storage.loadBills();
  } catch (err) {
    if (!hydrated) {
      showToast(err.message || 'Could not load global Google Drive.', 'error');
    }
  } finally {
    state.loading = false;
    state.syncing = false;
  }

  const todaySeg = getDateFolderSegments(getTodayISO(), storage.rootFolderName || 'Bills');
  state.expandedYears.add(todaySeg.year);
  state.expandedMonths.add(`${todaySeg.year}/${todaySeg.month}`);

  updateChrome();
  renderCurrentView();
  evaluateScheduledAlerts(true);

  // Foreground exact-minute scheduler check (checks every 45s for 12:00 PM 5-day & 10 AM-EOD hourly alerts)
  setInterval(() => {
    evaluateScheduledAlerts(false);
  }, 45000);
}

init();
