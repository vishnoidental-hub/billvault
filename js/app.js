// BillVault Main Application Controller
import {
  CATEGORIES,
  CURRENCIES,
  MONTH_NAMES,
  loadSettings,
  saveSettings,
  getCategoryMeta,
  formatMoney,
  getDateFolderSegments,
  getTodayISO,
  formatReadableDate,
  formatFileSize
} from './config.js';
import { StorageManager } from './storage.js';
import { renderMonthlyChart, renderCategoryBreakdown } from './ui-charts.js';

// ---------- State ----------
const state = {
  settings: loadSettings(),
  view: 'overview', // 'overview' | 'folders' | 'bills' | 'settings'
  selectedChartYear: String(new Date().getFullYear()),
  // Date Explorer selection
  folderSelection: { year: null, month: null, date: null },
  expandedYears: new Set([String(new Date().getFullYear())]),
  expandedMonths: new Set(),
  // All Bills filters
  filters: {
    query: '',
    category: 'all',
    month: 'all',
    sort: 'date-desc'
  },
  // Modal form temp attachments
  editingBill: null,
  pendingNewFiles: [],
  removedExistingFileIds: [],
  activePreviewUrls: [],
  deferredInstallPrompt: null
};

const storage = new StorageManager(state.settings);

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

function buildDateTree(bills, rootFolderName) {
  // Structure: year -> { total, count, months: Map(monthFolder -> { monthNum, monthName, total, count, dates: Map(date -> { total, count, bills, folderId }) }) }
  const tree = new Map();
  for (const b of bills) {
    const seg = getDateFolderSegments(b.date, rootFolderName);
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
        folderId: b.folderId || null,
        bills: []
      });
    }
    const dNode = mNode.dates.get(seg.date);
    dNode.total += Number(b.amount) || 0;
    dNode.count += 1;
    if (!dNode.folderId && b.folderId) dNode.folderId = b.folderId;
    dNode.bills.push(b);
  }
  return tree;
}

// ---------- Chrome & Navigation ----------
function updateChrome() {
  const bills = storage.bills;
  const uniqueDates = new Set(bills.map(b => b.date).filter(Boolean));
  const navBillCount = document.getElementById('navBillCount');
  const navDateCount = document.getElementById('navDateCount');
  if (navBillCount) navBillCount.textContent = bills.length;
  if (navDateCount) navDateCount.textContent = uniqueDates.size;

  // Nav active state
  document.querySelectorAll('[data-view]').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-view') === state.view);
  });

  const titles = {
    overview: 'Overview',
    folders: 'Date-Wise Folders',
    bills: 'All Bills',
    settings: 'Google Drive & Settings'
  };
  document.getElementById('topbarTitle').textContent = titles[state.view] || 'BillVault';

  const isDrive = storage.isDriveConnected();
  const user = storage.getUser();
  const pill = document.getElementById('topbarModePill');
  if (isDrive) {
    pill.className = 'pill-badge drive';
    pill.innerHTML = `<span class="status-dot drive"></span> Google Drive`;
  } else {
    pill.className = 'pill-badge local';
    pill.innerHTML = `<span class="status-dot local"></span> Local Vault`;
  }

  const card = document.getElementById('sidebarStorageCard');
  if (isDrive) {
    card.innerHTML = `
      <div class="storage-status-row">
        <span class="status-dot drive"></span>
        <span>Google Drive Synced</span>
      </div>
      <div class="storage-meta">
        ${escapeHtml(user?.email || user?.name || 'Connected')}<br/>
        Root: <span class="mono">/${escapeHtml(state.settings.rootFolderName || 'Bills')}</span>
      </div>
      ${storage.rootFolderId ? `<a class="storage-action-btn" style="display:block;text-align:center;text-decoration:none;" href="https://drive.google.com/drive/folders/${encodeURIComponent(storage.rootFolderId)}" target="_blank" rel="noopener">Open in Drive ↗</a>` : ''}
    `;
  } else {
    card.innerHTML = `
      <div class="storage-status-row">
        <span class="status-dot local"></span>
        <span>Local Vault (Demo)</span>
      </div>
      <div class="storage-meta">Stored in browser IndexedDB. Connect Google Drive to save into cloud date folders.</div>
      <button class="storage-action-btn" id="sidebarConnectBtn" type="button">Connect Google Drive →</button>
    `;
    const cBtn = document.getElementById('sidebarConnectBtn');
    if (cBtn) cBtn.addEventListener('click', () => navigateTo('settings'));
  }
}

function navigateTo(view) {
  state.view = view;
  updateChrome();
  renderCurrentView();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// ---------- Shared Bill Row Component ----------
function renderBillRowHtml(bill) {
  const cat = getCategoryMeta(bill.category);
  const fileCount = (bill.files || []).length;
  return `
    <div class="bill-row" data-bill-id="${escapeHtml(bill.id)}" role="button" tabindex="0">
      <div class="bill-cat-icon" style="background:${cat.bg};color:${cat.color};">${cat.icon}</div>
      <div class="bill-main">
        <div class="bill-title-row">
          <span class="bill-vendor">${escapeHtml(bill.vendor)}</span>
        </div>
        <div class="bill-meta">
          <span>📅 ${escapeHtml(formatReadableDate(bill.date))}</span>
          <span>• ${escapeHtml(cat.label)}</span>
          <span class="bill-folder-chip">📁 ${escapeHtml(bill.folderPath)}</span>
        </div>
      </div>
      <div class="bill-right">
        <div class="bill-amount tabular">${escapeHtml(formatMoney(bill.amount, bill.currency || state.settings.currency))}</div>
        ${fileCount > 0 ? `<div class="bill-files-pill">📎 ${fileCount} file${fileCount > 1 ? 's' : ''}</div>` : `<div style="font-size:11px;color:var(--text-muted);margin-top:4px;">No attachment</div>`}
      </div>
    </div>
  `;
}

function bindBillRowClicks(container) {
  container.querySelectorAll('.bill-row[data-bill-id]').forEach(row => {
    const open = () => {
      const id = row.getAttribute('data-bill-id');
      const bill = storage.bills.find(b => b.id === id);
      if (bill) openBillDetailModal(bill);
    };
    row.addEventListener('click', open);
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        open();
      }
    });
  });
}

// ---------- VIEW 1: Overview ----------
function renderOverview(container) {
  const bills = storage.bills;
  const currency = state.settings.currency || 'INR';
  const now = new Date();
  const thisMonthPrefix = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const thisYearPrefix = String(now.getFullYear());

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

  const isDrive = storage.isDriveConnected();
  const bannerHtml = !isDrive ? `
    <div class="banner">
      <div class="banner-text">
        <strong>You are in Local Vault (Demo) Mode.</strong> Bills are safely stored in your browser so you can explore right away. Connect your Google Drive to automatically organize bills into <span class="mono">${escapeHtml(state.settings.rootFolderName || 'Bills')}/YYYY/MM-Month/YYYY-MM-DD/</span> folders.
      </div>
      <div class="banner-actions">
        <button class="btn btn-sm btn-primary" id="bannerConnectDriveBtn" type="button">Connect Google Drive</button>
      </div>
    </div>
  ` : '';

  const recentBills = bills.slice(0, 6);

  container.innerHTML = `
    ${bannerHtml}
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
        <div class="kpi-sub">${totalFiles} receipt file${totalFiles === 1 ? '' : 's'} attached</div>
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
          <div class="card-subtitle">Latest receipts sorted by bill date</div>
        </div>
        <div style="display:flex;gap:8px;">
          <button class="btn btn-sm" id="overviewViewAllBtn" type="button">View All →</button>
          <button class="btn btn-sm btn-primary" id="overviewAddBillBtn" type="button">+ Add Bill</button>
        </div>
      </div>
      ${recentBills.length > 0
        ? `<div class="bill-list">${recentBills.map(renderBillRowHtml).join('')}</div>`
        : `<div class="empty-state">
            <div class="empty-icon">🧾</div>
            <div class="empty-title">No bills stored yet</div>
            <p>Snap a receipt photo or upload a PDF to organize it date-wise.</p>
            <button class="btn btn-primary" id="emptyAddBillBtn" type="button">+ Add Your First Bill</button>
          </div>`}
    </section>
  `;

  const bannerBtn = document.getElementById('bannerConnectDriveBtn');
  if (bannerBtn) bannerBtn.addEventListener('click', () => navigateTo('settings'));

  const yearSel = document.getElementById('chartYearSelect');
  yearSel.addEventListener('change', (e) => {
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
  document.getElementById('overviewAddBillBtn')?.addEventListener('click', () => openBillFormModal());
  document.getElementById('emptyAddBillBtn')?.addEventListener('click', () => openBillFormModal());
  bindBillRowClicks(container);
}

// ---------- VIEW 2: Date-Wise Folder Explorer ----------
function renderDateFolders(container) {
  const bills = storage.bills;
  const rootName = state.settings.rootFolderName || 'Bills';
  const currency = state.settings.currency || 'INR';
  const tree = buildDateTree(bills, rootName);
  const sel = state.folderSelection;

  // Build sorted years
  const sortedYears = Array.from(tree.values()).sort((a, b) => b.year.localeCompare(a.year));

  // Filter bills matching current folder selection
  let filtered = bills;
  let activeFolderId = storage.rootFolderId;
  if (sel.year) {
    filtered = filtered.filter(b => getDateFolderSegments(b.date, rootName).year === sel.year);
  }
  if (sel.month) {
    filtered = filtered.filter(b => getDateFolderSegments(b.date, rootName).month === sel.month);
  }
  if (sel.date) {
    filtered = filtered.filter(b => b.date === sel.date);
    const matchingDate = filtered.find(b => b.folderId);
    if (matchingDate) activeFolderId = matchingDate.folderId;
  }

  const filteredTotal = filtered.reduce((s, b) => s + (Number(b.amount) || 0), 0);

  // Build Tree HTML
  let treeHtml = `
    <button class="tree-node-btn ${!sel.year ? 'active' : ''}" data-select-root="1" type="button">
      <span>🗂️</span>
      <span>${escapeHtml(rootName)} (All)</span>
      <span class="tree-node-count">${bills.length}</span>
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

  // Group filtered bills by exact date
  const dateGroups = new Map();
  for (const b of filtered) {
    if (!dateGroups.has(b.date)) dateGroups.set(b.date, []);
    dateGroups.get(b.date).push(b);
  }
  const sortedGroupEntries = Array.from(dateGroups.entries()).sort((a, b) => b[0].localeCompare(a[0]));

  const groupsHtml = sortedGroupEntries.length > 0
    ? sortedGroupEntries.map(([dateStr, groupBills]) => {
        const daySum = groupBills.reduce((s, b) => s + (Number(b.amount) || 0), 0);
        return `
          <div class="date-group-header">
            <div class="date-group-title">
              <span>📅 ${escapeHtml(formatReadableDate(dateStr))}</span>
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
        <div class="empty-title">This folder has no bills yet</div>
        <p>Add a bill to automatically create its date folder in Google Drive.</p>
        <button class="btn btn-primary" id="folderEmptyAddBtn" type="button">+ Add Bill</button>
      </div>`;

  // Breadcrumb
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

  container.innerHTML = `
    <div class="explorer-layout">
      <aside class="tree-panel">
        <div class="tree-title">Google Drive Hierarchy</div>
        ${treeHtml}
      </aside>

      <div>
        <div class="breadcrumb-bar">
          <div class="breadcrumbs">${crumbs.join('')}</div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <span class="tabular" style="font-size:13px;font-weight:700;color:var(--text-secondary);">
              ${filtered.length} bill${filtered.length === 1 ? '' : 's'} · ${escapeHtml(formatMoney(filteredTotal, currency))}
            </span>
            ${storage.isDriveConnected() && activeFolderId ? `<a class="btn btn-sm" href="https://drive.google.com/drive/folders/${encodeURIComponent(activeFolderId)}" target="_blank" rel="noopener">Open in Drive ↗</a>` : ''}
            <button class="btn btn-sm btn-primary" id="folderAddBillBtn" type="button">+ Add Bill${sel.date ? ' to ' + escapeHtml(sel.date) : ''}</button>
          </div>
        </div>
        ${groupsHtml}
      </div>
    </div>
  `;

  // Bind tree clicks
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

  // Breadcrumb clicks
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

  document.getElementById('folderAddBillBtn')?.addEventListener('click', () => openBillFormModal(null, sel.date || getTodayISO()));
  document.getElementById('folderEmptyAddBtn')?.addEventListener('click', () => openBillFormModal(null, sel.date || getTodayISO()));
  bindBillRowClicks(container);
}

// ---------- VIEW 3: All Bills (Search & Filter + CSV Export) ----------
function getFilteredBills() {
  const f = state.filters;
  const q = f.query.trim().toLowerCase();
  let list = storage.bills.filter(b => {
    if (f.category !== 'all' && b.category !== f.category) return false;
    if (f.month !== 'all' && !(b.date || '').startsWith(f.month)) return false;
    if (q) {
      const hay = [
        b.vendor,
        b.notes,
        b.date,
        b.folderPath,
        getCategoryMeta(b.category).label,
        ...(b.files || []).map(x => x.name + ' ' + (x.originalName || ''))
      ].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  list = [...list].sort((a, b) => {
    switch (f.sort) {
      case 'date-asc': return (a.date || '').localeCompare(b.date || '');
      case 'amount-desc': return (Number(b.amount) || 0) - (Number(a.amount) || 0);
      case 'amount-asc': return (Number(a.amount) || 0) - (Number(b.amount) || 0);
      default: return (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || '');
    }
  });
  return list;
}

function exportBillsToCsv(bills) {
  const headers = ['Date', 'Vendor', 'Amount', 'Currency', 'Category', 'Notes', 'Drive Folder Path', 'Files'];
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = bills.map(b => [
    b.date,
    b.vendor,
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
  const f = state.filters;
  const currency = state.settings.currency || 'INR';

  // Unique YYYY-MM options from existing bills
  const monthSet = new Set(storage.bills.map(b => (b.date || '').slice(0, 7)).filter(x => x.length === 7));
  const monthOpts = Array.from(monthSet).sort((a, b) => b.localeCompare(a));

  const filtered = getFilteredBills();
  const sum = filtered.reduce((s, b) => s + (Number(b.amount) || 0), 0);

  container.innerHTML = `
    <div class="filters-bar">
      <input class="input" type="search" id="billSearchInput" placeholder="Search vendor, notes, date, filename..." value="${escapeHtml(f.query)}" />
      <select class="select" id="billCatFilter">
        <option value="all">All Categories</option>
        ${CATEGORIES.map(c => `<option value="${c.id}" ${f.category === c.id ? 'selected' : ''}>${c.icon} ${c.label}</option>`).join('')}
      </select>
      <select class="select" id="billMonthFilter">
        <option value="all">All Months</option>
        ${monthOpts.map(m => {
          const [yr, mm] = m.split('-');
          const lbl = `${MONTH_NAMES[parseInt(mm, 10) - 1]} ${yr}`;
          return `<option value="${m}" ${f.month === m ? 'selected' : ''}>${lbl}</option>`;
        }).join('')}
      </select>
      <select class="select" id="billSortFilter">
        <option value="date-desc" ${f.sort === 'date-desc' ? 'selected' : ''}>Date: Newest</option>
        <option value="date-asc" ${f.sort === 'date-asc' ? 'selected' : ''}>Date: Oldest</option>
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
            <div class="empty-title">No matching bills found</div>
            <p>Try clearing your search or category filter, or add a new bill.</p>
          </div>`}
    </div>
  `;

  const searchInput = document.getElementById('billSearchInput');
  searchInput.addEventListener('input', (e) => {
    state.filters.query = e.target.value;
    // Update list without losing focus in search box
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
      bindBillRowClicks(listArea);
    }
    const csvBtn = document.getElementById('exportCsvBtn');
    if (csvBtn) csvBtn.disabled = nextFiltered.length === 0;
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

// ---------- VIEW 4: Settings & Google Drive Setup ----------
async function renderSettings(container) {
  const isDrive = storage.isDriveConnected();
  const user = storage.getUser();
  const origin = window.location.origin;
  const localCount = await storage.getLocalBillCount();

  container.innerHTML = `
    <div class="settings-grid">
      <div style="display:flex;flex-direction:column;gap:18px;">
        <section class="card">
          <div class="card-header">
            <div>
              <h2 class="card-title">Google Drive Connection</h2>
              <div class="card-subtitle">Bills are stored privately in your own Google Drive</div>
            </div>
            <span class="pill-badge ${isDrive ? 'drive' : 'local'}">
              <span class="status-dot ${isDrive ? 'drive' : 'local'}"></span>
              ${isDrive ? 'Connected' : 'Not Connected'}
            </span>
          </div>

          ${isDrive ? `
            <div style="padding:12px 14px;border-radius:10px;background:var(--primary-light);border:1px solid var(--primary-border);margin-bottom:16px;font-size:13.5px;">
              <div><strong>Signed in as:</strong> ${escapeHtml(user?.name || 'Google Account')} ${user?.email ? `(${escapeHtml(user.email)})` : ''}</div>
              <div style="margin-top:4px;"><strong>Folder format:</strong> <span class="mono">${escapeHtml(state.settings.rootFolderName || 'Bills')}/YYYY/MM-Month/YYYY-MM-DD/</span></div>
            </div>
          ` : ''}

          <div class="form-grid">
            <div class="form-field full">
              <label class="form-label" for="clientIdInput">Google OAuth 2.0 Client ID</label>
              <input class="input mono" type="text" id="clientIdInput" placeholder="1234567890-xxxxxxxxxxxx.apps.googleusercontent.com" value="${escapeHtml(state.settings.googleClientId || '')}" />
            </div>
            <div class="form-field full">
              <label class="form-label" for="rootFolderInput">Root Folder Name in Google Drive</label>
              <input class="input mono" type="text" id="rootFolderInput" placeholder="Bills" value="${escapeHtml(state.settings.rootFolderName || 'Bills')}" />
            </div>
          </div>

          <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:16px;">
            ${!isDrive ? `
              <button class="btn btn-primary" id="connectDriveBtn" type="button">Sign in & Connect Google Drive</button>
              <button class="btn" id="saveDriveConfigBtn" type="button">Save Settings</button>
            ` : `
              <button class="btn btn-primary" id="syncLocalToDriveBtn" type="button" ${localCount === 0 ? 'disabled' : ''}>
                ☁️ Sync ${localCount} Local Bill${localCount === 1 ? '' : 's'} to Drive
              </button>
              <button class="btn" id="rebuildIndexBtn" type="button">🔄 Rebuild Drive Index</button>
              <button class="btn btn-danger" id="disconnectDriveBtn" type="button">Disconnect</button>
            `}
          </div>

          <div class="upload-progress-bar" id="settingsProgress">
            <span class="spinner"></span>
            <span id="settingsProgressText">Working...</span>
          </div>
        </section>

        <section class="card">
          <div class="card-header">
            <div>
              <h2 class="card-title">App Preferences & PWA</h2>
              <div class="card-subtitle">Currency, appearance, and offline installation</div>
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
          </div>

          <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:16px;">
            ${state.deferredInstallPrompt ? `<button class="btn btn-primary" id="installPwaBtn" type="button">📲 Install BillVault App</button>` : ''}
            <button class="btn btn-danger" id="clearLocalVaultBtn" type="button">Clear Local Demo Vault (${localCount})</button>
          </div>
        </section>
      </div>

      <section class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">5-Minute Google Drive Setup Guide</h2>
            <div class="card-subtitle">One-time free Google Cloud configuration for your own private Drive</div>
          </div>
        </div>
        <ol class="setup-steps">
          <li class="setup-step">
            <span class="step-num">1</span>
            <div>Open <a href="https://console.cloud.google.com/" target="_blank" rel="noopener" style="color:var(--primary);font-weight:600;">Google Cloud Console</a> and create a new project (e.g. <strong>BillVault</strong>).</div>
          </li>
          <li class="setup-step">
            <span class="step-num">2</span>
            <div>Go to <strong>APIs &amp; Services → Library</strong>, search for <strong>Google Drive API</strong>, and click <strong>Enable</strong>.</div>
          </li>
          <li class="setup-step">
            <span class="step-num">3</span>
            <div>Go to <strong>Google Auth Platform (OAuth consent screen)</strong> → Choose <strong>External</strong> → Fill App Name (<code>BillVault</code>) and your email → Under <strong>Audience / Test users</strong>, add your Gmail address.</div>
          </li>
          <li class="setup-step">
            <span class="step-num">4</span>
            <div>Go to <strong>Clients / Credentials → Create OAuth client ID</strong> → Application type: <strong>Web application</strong>.</div>
          </li>
          <li class="setup-step">
            <span class="step-num">5</span>
            <div>
              Under <strong>Authorized JavaScript origins</strong>, add this exact URL:
              <div class="copy-box">
                <code id="originCodeText">${escapeHtml(origin)}</code>
                <button class="btn btn-sm" id="copyOriginBtn" type="button">Copy</button>
              </div>
            </div>
          </li>
          <li class="setup-step">
            <span class="step-num">6</span>
            <div>Copy the generated <strong>Client ID</strong> (ending in <code>.apps.googleusercontent.com</code>), paste it on the left, and click <strong>Sign in &amp; Connect Google Drive</strong>!</div>
          </li>
        </ol>
        <div style="margin-top:16px;padding:12px;border-radius:10px;background:var(--surface-subtle);font-size:12.5px;color:var(--text-secondary);line-height:1.5;">
          <strong>Privacy First:</strong> BillVault requests only the least-privilege <code>drive.file</code> scope — it can only see and organize folders/files created by BillVault itself, never your other Drive files. Your data goes straight from your browser to Google Drive with no third-party server.
        </div>
      </section>
    </div>
  `;

  const setProgress = (visible, msg = '') => {
    const bar = document.getElementById('settingsProgress');
    const txt = document.getElementById('settingsProgressText');
    if (bar) bar.classList.toggle('visible', visible);
    if (txt) txt.textContent = msg;
  };

  document.getElementById('copyOriginBtn')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(origin);
      showToast('Copied origin URL to clipboard!', 'success');
    } catch {
      showToast('Select and copy the URL manually.', 'info');
    }
  });

  document.getElementById('saveDriveConfigBtn')?.addEventListener('click', async () => {
    state.settings.googleClientId = document.getElementById('clientIdInput').value.trim();
    state.settings.rootFolderName = document.getElementById('rootFolderInput').value.trim() || 'Bills';
    saveSettings(state.settings);
    storage.updateSettings(state.settings);
    await storage.loadBills();
    updateChrome();
    showToast('Drive settings saved.', 'success');
  });

  document.getElementById('connectDriveBtn')?.addEventListener('click', async () => {
    const clientId = document.getElementById('clientIdInput').value.trim();
    const rootFolder = document.getElementById('rootFolderInput').value.trim() || 'Bills';
    if (!clientId) {
      showToast('Please paste your Google OAuth Client ID first.', 'error');
      return;
    }
    state.settings.googleClientId = clientId;
    state.settings.rootFolderName = rootFolder;
    saveSettings(state.settings);
    storage.updateSettings(state.settings);

    try {
      setProgress(true, 'Signing in with Google and loading your Drive vault...');
      const profile = await storage.connectDrive(clientId);
      saveSettings(state.settings);
      updateChrome();
      showToast(`Connected Google Drive (${profile.email || profile.name})!`, 'success');
      renderSettings(container);
    } catch (err) {
      showToast(err.message || 'Could not connect Google Drive.', 'error');
    } finally {
      setProgress(false);
    }
  });

  document.getElementById('disconnectDriveBtn')?.addEventListener('click', async () => {
    storage.disconnectDrive();
    saveSettings(state.settings);
    await storage.loadBills();
    updateChrome();
    showToast('Disconnected from Google Drive. Switched to Local Vault.', 'info');
    renderSettings(container);
  });

  document.getElementById('syncLocalToDriveBtn')?.addEventListener('click', async () => {
    try {
      setProgress(true, 'Syncing local bills to Google Drive date folders...');
      const count = await storage.syncLocalBillsToDrive(msg => setProgress(true, msg));
      updateChrome();
      showToast(count > 0 ? `Synced ${count} bill(s) to Google Drive!` : 'All local bills are already in Drive.', 'success');
      renderSettings(container);
    } catch (err) {
      showToast(err.message || 'Sync failed.', 'error');
    } finally {
      setProgress(false);
    }
  });

  document.getElementById('rebuildIndexBtn')?.addEventListener('click', async () => {
    try {
      setProgress(true, 'Scanning Google Drive for BillVault files...');
      const total = await storage.rebuildDriveIndex();
      updateChrome();
      showToast(`Rebuilt index with ${total} bill(s) from Google Drive.`, 'success');
      renderSettings(container);
    } catch (err) {
      showToast(err.message || 'Failed to rebuild Drive index.', 'error');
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

  document.getElementById('installPwaBtn')?.addEventListener('click', async () => {
    if (!state.deferredInstallPrompt) return;
    state.deferredInstallPrompt.prompt();
    const { outcome } = await state.deferredInstallPrompt.userChoice;
    state.deferredInstallPrompt = null;
    if (outcome === 'accepted') showToast('BillVault installed!', 'success');
    renderSettings(container);
  });

  document.getElementById('clearLocalVaultBtn')?.addEventListener('click', async () => {
    if (!confirm('Clear all bills stored in the browser Local Vault? (This does NOT affect Google Drive.)')) return;
    await storage.clearLocalBills();
    updateChrome();
    showToast('Local Vault cleared.', 'info');
    renderSettings(container);
  });
}

function renderCurrentView() {
  const container = document.getElementById('viewContainer');
  if (!container) return;
  switch (state.view) {
    case 'folders':
      renderDateFolders(container);
      break;
    case 'bills':
      renderAllBills(container);
      break;
    case 'settings':
      renderSettings(container);
      break;
    default:
      renderOverview(container);
  }
}

// ---------- Add / Edit Bill Modal ----------
function populateFormSelects() {
  const catSel = document.getElementById('billCategoryInput');
  catSel.innerHTML = CATEGORIES.map(c => `<option value="${c.id}">${c.icon} ${c.label}</option>`).join('');
  const curSel = document.getElementById('billCurrencyInput');
  curSel.innerHTML = CURRENCIES.map(c => `<option value="${c.code}">${c.label}</option>`).join('');
}

function updateDrivePathPreview() {
  const dateVal = document.getElementById('billDateInput').value || getTodayISO();
  const seg = getDateFolderSegments(dateVal, state.settings.rootFolderName || 'Bills');
  document.getElementById('drivePathText').textContent = `Drive Path: ${seg.pathString}/`;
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
          <div style="color:var(--text-muted);">${formatFileSize(f.size)} · Saved</div>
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
      renderFormFilePreviews();
    });
  });
}

function addFilesToForm(fileList) {
  for (const file of Array.from(fileList || [])) {
    const isImage = (file.type || '').startsWith('image/');
    const previewUrl = isImage ? URL.createObjectURL(file) : null;
    state.pendingNewFiles.push({ file, previewUrl });
  }
  renderFormFilePreviews();
}

function openBillFormModal(bill = null, defaultDate = null) {
  state.editingBill = bill;
  state.pendingNewFiles.forEach(p => p.previewUrl && URL.revokeObjectURL(p.previewUrl));
  state.pendingNewFiles = [];
  state.removedExistingFileIds = [];

  document.getElementById('billModalTitle').textContent = bill ? 'Edit Bill' : 'Add New Bill';
  document.getElementById('submitBillBtn').textContent = bill ? 'Update Bill' : (storage.isDriveConnected() ? 'Upload to Google Drive' : 'Save Bill');
  document.getElementById('billIdInput').value = bill?.id || '';
  document.getElementById('billDateInput').value = bill?.date || defaultDate || getTodayISO();
  document.getElementById('billCategoryInput').value = bill?.category || 'groceries';
  document.getElementById('billVendorInput').value = bill?.vendor || '';
  document.getElementById('billAmountInput').value = bill ? bill.amount : '';
  document.getElementById('billCurrencyInput').value = bill?.currency || state.settings.currency || 'INR';
  document.getElementById('billNotesInput').value = bill?.notes || '';
  document.getElementById('cameraFileInput').value = '';
  document.getElementById('galleryFileInput').value = '';
  document.getElementById('billSaveProgress').classList.remove('visible');
  document.getElementById('submitBillBtn').disabled = false;

  updateDrivePathPreview();
  renderFormFilePreviews();
  document.getElementById('billFormModal').classList.add('open');
  setTimeout(() => document.getElementById('billVendorInput').focus(), 60);
}

function closeBillFormModal() {
  state.pendingNewFiles.forEach(p => p.previewUrl && URL.revokeObjectURL(p.previewUrl));
  state.pendingNewFiles = [];
  state.removedExistingFileIds = [];
  state.editingBill = null;
  document.getElementById('billFormModal').classList.remove('open');
}

async function handleBillFormSubmit(e) {
  e.preventDefault();
  const submitBtn = document.getElementById('submitBillBtn');
  const progressBar = document.getElementById('billSaveProgress');
  const progressText = document.getElementById('billSaveProgressText');

  const billInput = {
    id: document.getElementById('billIdInput').value || undefined,
    date: document.getElementById('billDateInput').value,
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
  progressText.textContent = storage.isDriveConnected()
    ? 'Uploading bill to Google Drive...'
    : 'Saving bill to Local Vault...';

  try {
    const newFiles = state.pendingNewFiles.map(x => x.file);
    const saved = await storage.saveBill(
      billInput,
      newFiles,
      state.removedExistingFileIds,
      (msg) => { progressText.textContent = msg; }
    );

    // Ensure the saved bill's year/month is expanded in Date Folders
    const seg = getDateFolderSegments(saved.date, state.settings.rootFolderName || 'Bills');
    state.expandedYears.add(seg.year);
    state.expandedMonths.add(`${seg.year}/${seg.month}`);

    closeBillFormModal();
    updateChrome();
    renderCurrentView();
    showToast(
      storage.isDriveConnected()
        ? `Saved "${saved.vendor}" to Drive folder ${saved.folderPath}!`
        : `Saved "${saved.vendor}" into ${saved.folderPath}.`,
      'success'
    );
  } catch (err) {
    showToast(err.message || 'Failed to save bill.', 'error');
    submitBtn.disabled = false;
    progressBar.classList.remove('visible');
  }
}

// ---------- Bill Detail & Attachment Preview Modal ----------
async function openBillDetailModal(bill) {
  revokePreviewUrls();
  const cat = getCategoryMeta(bill.category);
  document.getElementById('detailModalTitle').textContent = bill.vendor;
  document.getElementById('detailFolderSubtitle').textContent = `📁 ${bill.folderPath}`;

  const body = document.getElementById('billDetailBody');
  const footer = document.getElementById('billDetailFooter');
  const files = bill.files || [];

  body.innerHTML = `
    <div class="detail-meta-grid">
      <div class="detail-stat">
        <div class="detail-stat-label">Amount</div>
        <div class="detail-stat-val tabular" style="color:var(--primary-text);font-size:17px;">${escapeHtml(formatMoney(bill.amount, bill.currency || state.settings.currency))}</div>
      </div>
      <div class="detail-stat">
        <div class="detail-stat-label">Bill Date</div>
        <div class="detail-stat-val">${escapeHtml(formatReadableDate(bill.date))}</div>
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
          <span class="spinner"></span> Loading receipt preview...
        </div>
      </div>
      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;font-size:12.5px;color:var(--text-muted);" id="detailFileActions"></div>
    ` : `
      <div class="preview-stage" style="min-height:140px;color:var(--text-muted);">
        No receipt image or PDF attached to this bill.
      </div>
    `}
  `;

  footer.innerHTML = `
    <button class="btn btn-danger" id="detailDeleteBtn" type="button" style="margin-right:auto;">Delete</button>
    ${bill.folderId && storage.isDriveConnected() ? `<a class="btn" href="https://drive.google.com/drive/folders/${encodeURIComponent(bill.folderId)}" target="_blank" rel="noopener">Open Date Folder ↗</a>` : ''}
    <button class="btn" id="detailEditBtn" type="button">Edit Bill</button>
    <button class="btn btn-primary" id="detailCloseOkBtn" type="button">Done</button>
  `;

  document.getElementById('billDetailModal').classList.add('open');

  document.getElementById('detailCloseOkBtn').addEventListener('click', closeBillDetailModal);
  document.getElementById('detailEditBtn').addEventListener('click', () => {
    closeBillDetailModal();
    openBillFormModal(bill);
  });
  document.getElementById('detailDeleteBtn').addEventListener('click', async () => {
    if (!confirm(`Delete bill "${bill.vendor}" (${bill.date})?${storage.isDriveConnected() ? ' Attached files will be moved to Google Drive Trash.' : ''}`)) return;
    try {
      await storage.deleteBill(bill.id);
      closeBillDetailModal();
      updateChrome();
      renderCurrentView();
      showToast(`Deleted "${bill.vendor}".`, 'info');
    } catch (err) {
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
      if (!blob) {
        stage.innerHTML = `<div style="color:var(--text-muted);padding:20px;text-align:center;">File preview unavailable locally.</div>`;
        return;
      }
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
          ${f.webViewLink ? `<a class="btn btn-sm" href="${escapeHtml(f.webViewLink)}" target="_blank" rel="noopener">Open in Drive ↗</a>` : ''}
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
  // Navigation
  document.querySelectorAll('[data-view]').forEach(btn => {
    btn.addEventListener('click', () => navigateTo(btn.getAttribute('data-view')));
  });

  // Add Bill triggers
  document.getElementById('sidebarAddBillBtn')?.addEventListener('click', () => openBillFormModal());
  document.getElementById('mobileAddBillBtn')?.addEventListener('click', () => openBillFormModal());

  // Theme toggle
  document.getElementById('themeToggleBtn')?.addEventListener('click', () => {
    state.settings.theme = state.settings.theme === 'dark' ? 'light' : 'dark';
    saveSettings(state.settings);
    applyTheme(state.settings.theme);
    const themeSel = document.getElementById('prefThemeSelect');
    if (themeSel) themeSel.value = state.settings.theme;
  });

  // Refresh
  document.getElementById('refreshBtn')?.addEventListener('click', async () => {
    try {
      await storage.loadBills();
      updateChrome();
      renderCurrentView();
      showToast('Bills refreshed.', 'info');
    } catch (err) {
      showToast(err.message || 'Refresh failed.', 'error');
    }
  });

  // Bill Form Modal
  document.getElementById('closeBillModalBtn')?.addEventListener('click', closeBillFormModal);
  document.getElementById('cancelBillModalBtn')?.addEventListener('click', closeBillFormModal);
  document.getElementById('billDateInput')?.addEventListener('change', updateDrivePathPreview);
  document.getElementById('billForm')?.addEventListener('submit', handleBillFormSubmit);

  document.getElementById('cameraFileInput')?.addEventListener('change', (e) => {
    addFilesToForm(e.target.files);
    e.target.value = '';
  });
  document.getElementById('galleryFileInput')?.addEventListener('change', (e) => {
    addFilesToForm(e.target.files);
    e.target.value = '';
  });

  // Drag & Drop zone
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
        addFilesToForm(e.dataTransfer.files);
      }
    });
  }

  // Detail Modal close
  document.getElementById('closeDetailModalBtn')?.addEventListener('click', closeBillDetailModal);

  // Backdrop click / Escape to close modals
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
    }
  });

  // PWA Install Prompt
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

  // Register Service Worker for PWA offline app shell
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  try {
    await storage.loadBills();
  } catch (err) {
    // If Google Drive token expired on reload, fall back gracefully to local mode
    state.settings.mode = 'local';
    saveSettings(state.settings);
    storage.updateSettings(state.settings);
    await storage.loadBills();
    showToast(err.message || 'Switched to Local Vault.', 'info');
  }

  // Auto-expand current year & month in Date Folders
  const todaySeg = getDateFolderSegments(getTodayISO(), state.settings.rootFolderName || 'Bills');
  state.expandedYears.add(todaySeg.year);
  state.expandedMonths.add(`${todaySeg.year}/${todaySeg.month}`);

  updateChrome();
  renderCurrentView();
}

init();
