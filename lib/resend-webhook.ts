// Resend delivery reports: check the signature (Resend signs with Svix) and note the result on the sign-up

import { createHmac, timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3';

const TOLERANCE_SECONDS = 5 * 60;
const SUPPRESSED = "Not sent: the address is on Resend's suppression list";

/**
 * True when the request was signed with our webhook secret and is recent. Signed content is
 * "id.timestamp.body" (HMAC-SHA256, key = the base64 part after "whsec_"); the signature header may hold
 * several space-separated "v1,<base64>" entries. `rawBody` must be exactly what was received.
 */
export function verifyResendSignature(rawBody: string, headers: Headers, secret: string, now: Date = new Date()): boolean {
  const id = headers.get('svix-id');
  const timestamp = headers.get('svix-timestamp');
  const signatures = headers.get('svix-signature');
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  if (!id || !timestamp || !signatures || key.length === 0) return false;
  const age = Math.abs(now.getTime() / 1000 - Number(timestamp));
  if (!Number.isFinite(age) || age > TOLERANCE_SECONDS) return false;

  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.${rawBody}`).digest();
  return signatures.split(' ').some((entry) => {
    const [version, value] = entry.split(',');
    if (version !== 'v1' || !value) return false;
    const given = Buffer.from(value, 'base64');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function bounceReason(bounce: { type?: unknown; subType?: unknown; message?: unknown; diagnosticCode?: unknown } | undefined): string {
  // The receiving server's own answer says what is wrong; Resend's message is often only general advice
  const answer = Array.isArray(bounce?.diagnosticCode) ? bounce.diagnosticCode.map(text).join(' ') : '';
  if (/\b5\.1\.[1236]\b/.test(answer)) return 'Bad email address: it does not exist';
  if (/\b[45]\.2\.2\b/.test(answer)) return 'Mailbox full';
  if (/\b5\.2\.1\b/.test(answer)) return 'Their mailbox is disabled';
  const subType = text(bounce?.subType);
  if (subType === 'MailboxFull') return 'Mailbox full';
  if (subType === 'Suppressed' || subType === 'OnAccountSuppressionList') return SUPPRESSED;
  if (subType === 'NoEmail') return 'Bad email address: it does not exist';
  if (text(bounce?.type) === 'Permanent' && subType === 'General') return 'Rejected for good: check the email address';
  const message = text(bounce?.message).replace(/\s+/g, ' ').trim();
  return message.slice(0, 200) || 'The mail server refused it';
}

/** What an event means for the email it is about; null for events we do not record */
function outcome(type: string, data: Record<string, unknown>): { status: 'delivered' | 'bounced' | 'failed'; reason: string | null } | null {
  switch (type) {
    case 'email.delivered':
      return { status: 'delivered', reason: null };
    case 'email.bounced':
      return { status: 'bounced', reason: bounceReason(data.bounce as Parameters<typeof bounceReason>[0]) };
    case 'email.suppressed':
      return { status: 'bounced', reason: SUPPRESSED };
    case 'email.complained':
      return { status: 'bounced', reason: 'It arrived, but was marked as spam' };
    case 'email.failed':
      return { status: 'failed', reason: 'The mail service could not send it' };
    default:
      return null;
  }
}

/**
 * Records one webhook event on the sign-up whose receipt or current photo link has that message id (a replaced
 * link has a new id, so old reports match nothing). Safe to repeat; "delivered" never replaces a bounce, in
 * whichever order the two arrive. Returns how many rows changed.
 */
export function applyEmailEvent(db: Database.Database, event: unknown): number {
  const { type, data } = (event ?? {}) as { type?: unknown; data?: Record<string, unknown> };
  const messageId = text(data?.email_id);
  const result = data ? outcome(text(type), data) : null;
  if (!result || !messageId) return 0;

  let changed = 0;
  for (const [status, error, id] of [
    ['email_status', 'email_error', 'email_message_id'],
    ['photo_email_status', 'photo_email_error', 'photo_email_message_id'],
  ]) {
    const onlyFromSent = result.status === 'delivered' ? ` AND ${status} IN ('pending', 'sent')` : '';
    changed += db.prepare(`UPDATE santa_photo_signups SET ${status} = ?, ${error} = ? WHERE ${id} = ?${onlyFromSent}`)
      .run(result.status, result.reason, messageId).changes;
  }
  return changed;
}
