import cron from 'node-cron';
import nodemailer from 'nodemailer';
import { v4 as uuidv4 } from 'uuid';
import { config } from '../config.js';
import { dbGet, dbSet, dbUpdate, logAudit } from './db.js';

let mailer = null;
if (config.smtp.host && config.smtp.user) {
  mailer = nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.port === 465,
    auth: {
      user: config.smtp.user,
      pass: config.smtp.pass,
    },
  });
}

async function sendEmail(to, subject, text) {
  if (!mailer || !to) return false;
  await mailer.sendMail({
    from: config.smtp.from,
    to,
    subject,
    text,
  });
  return true;
}

async function sendTwilioWhatsAppOrSms(to, body, channel = 'whatsapp') {
  if (!config.twilio.accountSid || !config.twilio.authToken || !to) return false;
  const url = `https://api.twilio.com/2010-04-01/Accounts/${config.twilio.accountSid}/Messages.json`;
  const auth = Buffer.from(`${config.twilio.accountSid}:${config.twilio.authToken}`).toString('base64');
  const from =
    channel === 'whatsapp'
      ? `whatsapp:${config.twilio.whatsappFrom}`
      : config.twilio.whatsappFrom;
  const formattedTo = channel === 'whatsapp' && !to.startsWith('whatsapp:') ? `whatsapp:${to}` : to;

  const params = new URLSearchParams({ From: from, To: formattedTo, Body: body });
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: params.toString(),
  });
  return res.ok;
}

export async function dispatchEventReminder(event, reminderType) {
  const team = (await dbGet('team')) || {};
  const assignments = Array.isArray(event.assignments) ? event.assignments : [];
  const label = reminderType === '48h' ? '48 hours' : '2 hours';
  const message = `Upcoming Shoot in ${label}: "${event.name}" on ${event.date} at ${event.time || 'TBD'} (${event.location || 'Location TBD'}). Client: ${event.clientName || 'N/A'} (${event.clientPhone || 'No phone'}).`;

  const sentRecords = [];

  for (const assignment of assignments) {
    const member = team[assignment.memberId];
    if (!member || member.status === 'removed') continue;

    let channel = 'push';
    let delivered = true;

    try {
      if (member.email && mailer) {
        await sendEmail(member.email, `Shoot Reminder (${label}): ${event.name}`, message);
        channel = 'email';
      } else if (member.phone && config.twilio.accountSid) {
        await sendTwilioWhatsAppOrSms(member.phone, message, 'whatsapp');
        channel = 'whatsapp';
      }
    } catch (err) {
      delivered = false;
      console.warn('[Scheduler] External notification failed, logged in-app:', err.message);
    }

    const notifId = uuidv4();
    const record = {
      id: notifId,
      eventId: event.id,
      memberId: member.id,
      memberName: member.name,
      channel,
      type: reminderType,
      message,
      status: delivered ? 'sent' : 'logged_only',
      sentAt: new Date().toISOString(),
    };
    await dbSet(`notifications/${notifId}`, record);
    sentRecords.push(record);
  }

  return sentRecords;
}

export async function runScheduledChecks() {
  try {
    const [eventsMap, studioSettings] = await Promise.all([
      dbGet('events'),
      dbGet('studioSettings'),
    ]);
    const events = Object.values(eventsMap || {});
    const now = Date.now();
    const retentionDays = studioSettings?.retentionDays || config.retentionDays || 180;

    for (const event of events) {
      if (!event || !event.date || event.archived) continue;

      const eventDateTime = new Date(`${event.date}T${event.time || '09:00'}:00`).getTime();
      if (!Number.isFinite(eventDateTime)) continue;

      const hoursUntil = (eventDateTime - now) / (1000 * 60 * 60);

      // 48-hour reminder window (between 24h and 48h before event)
      if (hoursUntil <= 48 && hoursUntil > 24 && !event.reminder48hSent) {
        await dispatchEventReminder(event, '48h');
        await dbUpdate(`events/${event.id}`, { reminder48hSent: true });
      }

      // 2-hour reminder window (between 0h and 2.5h before event)
      if (hoursUntil <= 2.5 && hoursUntil > 0 && !event.reminder2hSent) {
        await dispatchEventReminder(event, '2h');
        await dbUpdate(`events/${event.id}`, { reminder2hSent: true });
      }

      // Data retention check
      const expiresAt = event.retentionExpiresAt
        ? new Date(event.retentionExpiresAt).getTime()
        : eventDateTime + retentionDays * 24 * 60 * 60 * 1000;

      if (now > expiresAt && !event.archived) {
        await dbUpdate(`events/${event.id}`, {
          archived: true,
          published: false,
          archivedAt: new Date().toISOString(),
        });
        await logAudit({
          action: 'event_archived_retention',
          targetType: 'event',
          targetId: event.id,
          details: `Auto-archived after ${retentionDays}-day retention window`,
        });
      }
    }
  } catch (err) {
    console.error('[Scheduler] Check failed:', err.message);
  }
}

export function startScheduler() {
  // Run every 15 minutes
  cron.schedule('*/15 * * * *', () => {
    runScheduledChecks();
  });
  console.log('[Scheduler] Event reminder (48h/2h) & data retention cron started');
}
