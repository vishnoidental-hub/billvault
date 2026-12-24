// Private Scheduled Function: Runs every hour 10:00 AM - 10:00 PM (EOD) Asia/Kolkata via Vercel Schedules
// - Every hour (10 AM to EOD): Fires HIGH-URGENCY notifications for unpaid bills DUE TODAY (and OVERDUE).
// - At 12:00 Noon: Fires ADVANCE WARNING notifications for unpaid bills due in 1 to 5 days.
import { handleSchedule } from '@vercel/schedules';
import { getEnvConfig, getAccessToken, loadBillsIndex, savePushConfig } from './_drive.js';
import {
  ensurePushConfig,
  getLocalTimeParts,
  categorizeDueBills,
  formatShortMoney,
  broadcastPushNotification
} from './_push.js';

export const POST = handleSchedule(async (metadata) => {
  try {
    // Guard against stale catch-up deliveries (> 45 mins past scheduledAt)
    const scheduledTime = metadata?.scheduledAt ? new Date(metadata.scheduledAt) : new Date();
    if (Date.now() - scheduledTime.getTime() > 45 * 60 * 1000) {
      console.log(`Skipping stale scheduled run ${metadata?.executionId} from ${scheduledTime.toISOString()}`);
      return;
    }

    const cfg = getEnvConfig();
    if (!cfg.isConfigured) return;

    const token = await getAccessToken();
    const pushConf = await ensurePushConfig(token, cfg.rootFolderName);
    if (!pushConf.subscriptions || pushConf.subscriptions.length === 0) {
      return;
    }

    const { dateISO, hour } = getLocalTimeParts(scheduledTime);
    const hourlySlot = `${dateISO}-${String(hour).padStart(2, '0')}`;
    const noonSlot = `${dateISO}-12`;

    const { bills } = await loadBillsIndex(token, cfg.rootFolderName, { skipIndexCache: true });
    const { overdue, dueToday, upcoming5Days } = categorizeDueBills(bills, dateISO);

    let configChanged = false;
    pushConf.lastSlots = pushConf.lastSlots || {};

    // 1. DUE TODAY (and OVERDUE): Every hour from 10 AM to EOD (22:00)
    if (hour >= 10 && hour <= 22 && (dueToday.length > 0 || overdue.length > 0)) {
      if (pushConf.lastSlots.hourly !== hourlySlot) {
        const urgentBills = [...dueToday, ...overdue];
        const totalAmt = urgentBills.reduce((s, b) => s + (Number(b.amount) || 0), 0);
        const currency = urgentBills[0]?.currency || 'INR';

        const title = dueToday.length > 0
          ? `🚨 URGENT: ${dueToday.length} Bill${dueToday.length > 1 ? 's' : ''} DUE TODAY (${formatShortMoney(totalAmt, currency)})!`
          : `🚨 OVERDUE ALERT: ${overdue.length} Unpaid Bill${overdue.length > 1 ? 's' : ''} (${formatShortMoney(totalAmt, currency)})!`;

        const lines = urgentBills.slice(0, 3).map(b => {
          const status = b.diffDays === 0 ? 'DUE TODAY' : `${Math.abs(b.diffDays)}d OVERDUE`;
          return `• ${b.vendor}: ${formatShortMoney(b.amount, b.currency)} (${status})`;
        });
        if (urgentBills.length > 3) {
          lines.push(`+ ${urgentBills.length - 3} more due/overdue bill(s)`);
        }

        await broadcastPushNotification(token, cfg.rootFolderName, pushConf, {
          title,
          body: lines.join('\n'),
          tag: `billvault-due-today-${hourlySlot}`,
          urgent: true,
          url: '/?alert=due'
        });

        pushConf.lastSlots.hourly = hourlySlot;
        configChanged = true;
      }
    }

    // 2. PRIOR TO 5 DAYS (1..5 days before Due Date): Daily at 12:00 Noon
    if (hour === 12 && upcoming5Days.length > 0) {
      if (pushConf.lastSlots.noon !== noonSlot) {
        const totalUpcoming = upcoming5Days.reduce((s, b) => s + (Number(b.amount) || 0), 0);
        const currency = upcoming5Days[0]?.currency || 'INR';

        const title = `⚠️ ${upcoming5Days.length} Bill${upcoming5Days.length > 1 ? 's' : ''} Due Within 5 Days (${formatShortMoney(totalUpcoming, currency)})`;
        const lines = upcoming5Days.slice(0, 3).map(b =>
          `• ${b.vendor}: ${formatShortMoney(b.amount, b.currency)} — Due in ${b.diffDays}d (${b.dueDate})`
        );
        if (upcoming5Days.length > 3) {
          lines.push(`+ ${upcoming5Days.length - 3} more upcoming bill(s)`);
        }

        await broadcastPushNotification(token, cfg.rootFolderName, pushConf, {
          title,
          body: lines.join('\n'),
          tag: `billvault-upcoming-${noonSlot}`,
          urgent: false,
          url: '/?alert=upcoming'
        });

        pushConf.lastSlots.noon = noonSlot;
        configChanged = true;
      }
    }

    if (configChanged) {
      await savePushConfig(token, pushConf, cfg.rootFolderName, pushConf._fileId);
    }
  } catch (err) {
    console.error('due-notifier schedule error:', err);
    throw err;
  }
});
