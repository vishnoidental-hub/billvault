// Shared Web Push (VAPID) + Due-Bill Notification Evaluation Logic
import webPush from 'web-push';
import { loadPushConfig, savePushConfig } from './_drive.js';

export const ALERT_TIMEZONE = process.env.ALERT_TIMEZONE || 'Asia/Kolkata';

/**
 * Ensures VAPID keys exist in Google Drive push config and returns full push config
 */
export async function ensurePushConfig(token, rootFolderName = 'Bills') {
  let conf = await loadPushConfig(token, rootFolderName);
  if (conf && conf.vapidKeys?.publicKey && conf.vapidKeys?.privateKey) {
    conf.subscriptions = Array.isArray(conf.subscriptions) ? conf.subscriptions : [];
    conf.lastSlots = conf.lastSlots || {};
    return conf;
  }

  const vapidKeys = webPush.generateVAPIDKeys();
  conf = {
    vapidKeys,
    subscriptions: conf?.subscriptions || [],
    lastSlots: conf?.lastSlots || {}
  };
  const fileId = await savePushConfig(token, conf, rootFolderName, conf?._fileId);
  return { ...conf, _fileId: fileId };
}

/**
 * Gets current local date (YYYY-MM-DD) and hour (0-23) in ALERT_TIMEZONE (Asia/Kolkata)
 */
export function getLocalTimeParts(dateObj = new Date(), timeZone = ALERT_TIMEZONE) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
  const parts = {};
  for (const p of fmt.formatToParts(dateObj)) {
    parts[p.type] = p.value;
  }
  const hour = Number(parts.hour === '24' ? 0 : parts.hour);
  const dateISO = `${parts.year}-${parts.month}-${parts.day}`;
  return { dateISO, hour, minute: Number(parts.minute || 0) };
}

export function diffDaysBetweenISO(fromISO, toISO) {
  const [fy, fm, fd] = fromISO.split('-').map(Number);
  const [ty, tm, td] = toISO.split('-').map(Number);
  const utcFrom = Date.UTC(fy, fm - 1, fd);
  const utcTo = Date.UTC(ty, tm - 1, td);
  return Math.round((utcTo - utcFrom) / 86400000);
}

export function formatShortMoney(amount, currency = 'INR') {
  const num = Number(amount) || 0;
  const sym = currency === 'INR' ? '₹' : (currency === 'USD' ? '$' : currency + ' ');
  return `${sym}${num.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Categorizes unpaid bills with due dates relative to todayISO
 */
export function categorizeDueBills(bills, todayISO) {
  const overdue = [];
  const dueToday = [];
  const upcoming5Days = []; // 1..5 days prior

  for (const b of bills) {
    if (!b.dueDate || b.paid) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(b.dueDate)) continue;
    const diff = diffDaysBetweenISO(todayISO, b.dueDate);
    if (diff < 0) {
      overdue.push({ ...b, diffDays: diff });
    } else if (diff === 0) {
      dueToday.push({ ...b, diffDays: 0 });
    } else if (diff >= 1 && diff <= 5) {
      upcoming5Days.push({ ...b, diffDays: diff });
    }
  }

  overdue.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  upcoming5Days.sort((a, b) => a.dueDate.localeCompare(b.dueDate));

  return { overdue, dueToday, upcoming5Days };
}

/**
 * Sends a Web Push payload to all subscribed devices and prunes expired subscriptions
 */
export async function broadcastPushNotification(token, rootFolderName, pushConf, payloadObj, targetSubscription = null) {
  webPush.setVapidDetails(
    'mailto:vishnoidental@gmail.com',
    pushConf.vapidKeys.publicKey,
    pushConf.vapidKeys.privateKey
  );

  const subs = targetSubscription ? [targetSubscription] : (pushConf.subscriptions || []);
  if (subs.length === 0) return { sent: 0, pruned: 0 };

  const payloadStr = JSON.stringify(payloadObj);
  const deadEndpoints = new Set();
  let sent = 0;

  await Promise.all(
    subs.map(async (sub) => {
      try {
        await webPush.sendNotification(sub, payloadStr, {
          TTL: 3600,
          urgency: payloadObj.urgent ? 'high' : 'normal'
        });
        sent++;
      } catch (err) {
        if (err.statusCode === 404 || err.statusCode === 410) {
          deadEndpoints.add(sub.endpoint);
        } else {
          console.error('Web Push send error:', err.statusCode, err.body || err.message);
        }
      }
    })
  );

  if (!targetSubscription && deadEndpoints.size > 0) {
    pushConf.subscriptions = (pushConf.subscriptions || []).filter(s => !deadEndpoints.has(s.endpoint));
    await savePushConfig(token, pushConf, rootFolderName, pushConf._fileId);
  }

  return { sent, pruned: deadEndpoints.size };
}
