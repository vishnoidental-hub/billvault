// GET / POST /api/push-config — Manage device Web Push subscriptions & send test alerts
import { getEnvConfig, verifyPin, getAccessToken, loadBillsIndex, savePushConfig } from './_drive.js';
import {
  ensurePushConfig,
  getLocalTimeParts,
  categorizeDueBills,
  formatShortMoney,
  broadcastPushNotification
} from './_push.js';

export async function GET(request) {
  try {
    const pin = verifyPin(request);
    if (!pin.ok) return pin.response;

    const cfg = getEnvConfig();
    if (!cfg.isConfigured) {
      return Response.json({ configured: false }, { status: 503 });
    }

    const token = await getAccessToken();
    const pushConf = await ensurePushConfig(token, cfg.rootFolderName);

    return Response.json({
      configured: true,
      publicKey: pushConf.vapidKeys.publicKey,
      subscriberCount: (pushConf.subscriptions || []).length
    });
  } catch (err) {
    console.error('GET /api/push-config error:', err);
    return Response.json({ error: err.message || 'Failed to load push config' }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const pin = verifyPin(request);
    if (!pin.ok) return pin.response;

    const cfg = getEnvConfig();
    if (!cfg.isConfigured) {
      return Response.json({ error: 'Global Google Drive is not configured.' }, { status: 503 });
    }

    const body = await request.json();
    const action = body?.action || 'subscribe';
    const subscription = body?.subscription;

    const token = await getAccessToken();
    const pushConf = await ensurePushConfig(token, cfg.rootFolderName);

    if (action === 'subscribe') {
      if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
        return Response.json({ error: 'Invalid push subscription.' }, { status: 400 });
      }
      const existingIdx = (pushConf.subscriptions || []).findIndex(s => s.endpoint === subscription.endpoint);
      const entry = {
        endpoint: subscription.endpoint,
        keys: subscription.keys,
        deviceLabel: String(body?.deviceLabel || 'Device').slice(0, 80),
        updatedAt: new Date().toISOString()
      };
      if (existingIdx >= 0) {
        pushConf.subscriptions[existingIdx] = entry;
      } else {
        pushConf.subscriptions.push(entry);
      }
      await savePushConfig(token, pushConf, cfg.rootFolderName, pushConf._fileId);
      return Response.json({
        ok: true,
        subscriberCount: pushConf.subscriptions.length
      });
    }

    if (action === 'unsubscribe') {
      if (subscription?.endpoint) {
        pushConf.subscriptions = (pushConf.subscriptions || []).filter(s => s.endpoint !== subscription.endpoint);
        await savePushConfig(token, pushConf, cfg.rootFolderName, pushConf._fileId);
      }
      return Response.json({
        ok: true,
        subscriberCount: pushConf.subscriptions.length
      });
    }

    if (action === 'test') {
      const { bills } = await loadBillsIndex(token, cfg.rootFolderName);
      const { dateISO } = getLocalTimeParts();
      const { overdue, dueToday, upcoming5Days } = categorizeDueBills(bills, dateISO);

      const urgentCount = dueToday.length + overdue.length;
      let title = '🔔 BillVault Push Alerts Active!';
      let messageBody = 'Hourly Due-Day (10 AM–EOD) & 12 PM 5-Day Advance notifications are armed on this device.';

      if (urgentCount > 0) {
        const first = dueToday[0] || overdue[0];
        title = `🚨 ${urgentCount} Bill${urgentCount > 1 ? 's' : ''} DUE NOW / OVERDUE!`;
        messageBody = `${first.vendor} (${formatShortMoney(first.amount, first.currency)})${urgentCount > 1 ? ` + ${urgentCount - 1} more` : ''} — Tap to view & mark paid.`;
      } else if (upcoming5Days.length > 0) {
        const first = upcoming5Days[0];
        title = `⚠️ ${upcoming5Days.length} Bill${upcoming5Days.length > 1 ? 's' : ''} Due Within 5 Days`;
        messageBody = `Next: ${first.vendor} (${formatShortMoney(first.amount, first.currency)}) due in ${first.diffDays}d (${first.dueDate}).`;
      }

      const result = await broadcastPushNotification(
        token,
        cfg.rootFolderName,
        pushConf,
        {
          title,
          body: messageBody,
          tag: 'billvault-test-' + Date.now(),
          urgent: urgentCount > 0,
          url: '/?alert=due'
        },
        subscription?.endpoint ? subscription : null
      );

      return Response.json({ ok: true, sent: result.sent });
    }

    return Response.json({ error: 'Unknown action.' }, { status: 400 });
  } catch (err) {
    console.error('POST /api/push-config error:', err);
    return Response.json({ error: err.message || 'Push configuration failed' }, { status: 500 });
  }
}
