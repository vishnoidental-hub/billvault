// Lightweight Zero-Dependency SVG Charts for BillVault
import { MONTH_NAMES, formatMoney, getCategoryMeta } from './config.js';

/**
 * Renders a responsive 12-month bar chart SVG for the selected year
 */
export function renderMonthlyChart(container, bills, year, currency, onMonthClick) {
  const totals = new Array(12).fill(0);
  const counts = new Array(12).fill(0);

  for (const b of bills) {
    if (!b.date || !b.date.startsWith(`${year}-`)) continue;
    const mIdx = parseInt(b.date.slice(5, 7), 10) - 1;
    if (mIdx >= 0 && mIdx < 12) {
      totals[mIdx] += Number(b.amount) || 0;
      counts[mIdx] += 1;
    }
  }

  const maxVal = Math.max(...totals, 1);
  const width = 620;
  const height = 220;
  const padTop = 26;
  const padBottom = 32;
  const padLeft = 10;
  const padRight = 10;
  const plotH = height - padTop - padBottom;
  const slotW = (width - padLeft - padRight) / 12;
  const barW = Math.min(30, slotW * 0.58);

  const currentMonthIdx = (new Date().getFullYear() === Number(year)) ? new Date().getMonth() : -1;

  const gridLines = [0, 0.5, 1].map(frac => {
    const y = padTop + plotH * (1 - frac);
    return `<line x1="${padLeft}" y1="${y}" x2="${width - padRight}" y2="${y}" stroke="var(--border)" stroke-dasharray="${frac === 0 ? '0' : '4 4'}" stroke-width="1"/>`;
  }).join('');

  const bars = totals.map((val, i) => {
    const h = val > 0 ? Math.max(6, (val / maxVal) * plotH) : 3;
    const x = padLeft + i * slotW + (slotW - barW) / 2;
    const y = padTop + plotH - h;
    const shortM = MONTH_NAMES[i].slice(0, 3);
    const isCurrent = i === currentMonthIdx;
    const fill = val > 0 ? (isCurrent ? '#0f766e' : '#14b8a6') : 'var(--border)';
    const labelVal = val > 0 ? formatCompactAmount(val) : '';

    return `
      <g class="bar-group" data-month="${String(i + 1).padStart(2, '0')}">
        <title>${MONTH_NAMES[i]} ${year}: ${formatMoney(val, currency)} (${counts[i]} bill${counts[i] === 1 ? '' : 's'})</title>
        <rect x="${padLeft + i * slotW}" y="${padTop}" width="${slotW}" height="${plotH + padBottom}" fill="transparent"/>
        <rect class="bar-rect" x="${x}" y="${y}" width="${barW}" height="${h}" rx="6" fill="${fill}" opacity="${val > 0 ? '0.92' : '0.45'}"/>
        ${labelVal ? `<text x="${x + barW / 2}" y="${y - 6}" text-anchor="middle" font-size="10.5" font-weight="600" fill="var(--text-secondary)">${labelVal}</text>` : ''}
        <text x="${x + barW / 2}" y="${height - 10}" text-anchor="middle" font-size="11.5" font-weight="${isCurrent ? '700' : '500'}" fill="${isCurrent ? 'var(--primary-text)' : 'var(--text-muted)'}">${shortM}</text>
      </g>
    `;
  }).join('');

  container.innerHTML = `
    <svg viewBox="0 0 ${width} ${height}" width="100%" height="220" role="img" aria-label="Monthly spending for ${year}">
      ${gridLines}
      ${bars}
    </svg>
  `;

  if (onMonthClick) {
    container.querySelectorAll('.bar-group').forEach(g => {
      g.addEventListener('click', () => {
        onMonthClick(year, g.getAttribute('data-month'));
      });
    });
  }
}

function formatCompactAmount(val) {
  if (val >= 100000) return (val / 1000).toFixed(0) + 'k';
  if (val >= 1000) return (val / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
  return String(Math.round(val));
}

/**
 * Renders category spending breakdown bars
 */
export function renderCategoryBreakdown(container, bills, currency) {
  const byCat = new Map();
  let total = 0;

  for (const b of bills) {
    const amt = Number(b.amount) || 0;
    total += amt;
    byCat.set(b.category || 'other', (byCat.get(b.category || 'other') || 0) + amt);
  }

  if (byCat.size === 0 || total === 0) {
    container.innerHTML = `<div class="empty-state" style="padding:28px 10px;"><div class="empty-icon">📊</div><div>Add bills to see category breakdown</div></div>`;
    return;
  }

  const sorted = Array.from(byCat.entries()).sort((a, b) => b[1] - a[1]).slice(0, 6);

  container.innerHTML = `<div class="cat-list">${sorted.map(([catId, sum]) => {
    const meta = getCategoryMeta(catId);
    const pct = Math.round((sum / total) * 100);
    return `
      <div>
        <div class="cat-row-top">
          <span class="cat-name"><span>${meta.icon}</span><span>${meta.label}</span></span>
          <span class="tabular"><strong>${formatMoney(sum, currency)}</strong> <span style="color:var(--text-muted);font-size:11.5px;">(${pct}%)</span></span>
        </div>
        <div class="cat-bar-track">
          <div class="cat-bar-fill" style="width:${Math.max(3, pct)}%;background:${meta.color};"></div>
        </div>
      </div>
    `;
  }).join('')}</div>`;
}
