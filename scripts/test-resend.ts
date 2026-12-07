/*
 Resend: sending (request, retries, SMTP fallback rules), webhook signatures, and what each report records
 Usage: node -r esbuild-register scripts/test-resend.ts
 */
import assert from 'assert';
import { createHmac } from 'node:crypto';
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { deliverMail, isEmailConfigured, sendDependencyReportEmail } from '../lib/email-service';
import { applyEmailEvent, verifyResendSignature } from '../lib/resend-webhook';
import { addSignup, listSignups, renewPhotoLink, setEmailStatus, setPhotoEmailStatus, validateSignup } from '../lib/santa-photos';

function print(msg: string) {
  console.log('[test-resend] ' + msg);
}

const tmpDir = path.join(process.cwd(), 'tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const dbPath = path.join(tmpDir, `test-resend-${process.pid}.db`);
const db = new Database(dbPath);

function answers(...statuses: number[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    calls.push({ url: String(url), init: init as RequestInit });
    const status = statuses[Math.min(calls.length - 1, statuses.length - 1)];
    return new Response(JSON.stringify(status < 300 ? { id: 'msg_1' } : { name: 'some_error' }), { status });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const mail = { fromName: 'Santa Claus 🎅', to: 'a@b.com', subject: 'Hi', text: 'Hello', html: '<p>Hello</p>' };

async function main() {
  for (const name of ['RESEND_API_KEY', 'RESEND_FROM_EMAIL', 'EMAIL_REPLY_TO', 'SMTP_USER', 'SMTP_PASS', 'SMTP_RETRY_ATTEMPTS']) delete process.env[name];

  print('Test 1: configuration');
  assert.strictEqual(isEmailConfigured(), false);
  await assert.rejects(() => deliverMail(mail), /configuration missing/);
  process.env.RESEND_API_KEY = 're_test';
  assert.strictEqual(isEmailConfigured(), false, 'a key without a From address is not enough');
  process.env.RESEND_FROM_EMAIL = 'santa@example.com';
  assert.strictEqual(isEmailConfigured(), true);
  process.env.SMTP_USER = 'me@gmail.com';

  print('Test 2: the request sent to Resend');
  const ok = answers(200);
  assert.deepStrictEqual(await deliverMail(mail, { fetchImpl: ok.fetchImpl }), { id: 'msg_1' });
  assert.strictEqual(ok.calls[0].url, 'https://api.resend.com/emails');
  const headers = ok.calls[0].init.headers as Record<string, string>;
  assert.strictEqual(headers.Authorization, 'Bearer re_test');
  const body = JSON.parse(String(ok.calls[0].init.body));
  assert.strictEqual(body.from, '"Santa Claus 🎅" <santa@example.com>');
  assert.deepStrictEqual(body.to, ['a@b.com']);
  assert.strictEqual(body.reply_to, 'me@gmail.com', 'replies go to the SMTP account by default');

  print('Test 3: retries keep one idempotency key; refusals are not retried');
  const busy = answers(429, 500, 200);
  await deliverMail(mail, { fetchImpl: busy.fetchImpl, initialDelayMs: 1 });
  assert.strictEqual(busy.calls.length, 3);
  assert.strictEqual(new Set(busy.calls.map((c) => (c.init.headers as Record<string, string>)['Idempotency-Key'])).size, 1);
  const refused = answers(422);
  await assert.rejects(() => deliverMail(mail, { fetchImpl: refused.fetchImpl, initialDelayMs: 1 }), /422/);
  assert.strictEqual(refused.calls.length, 1);
  process.env.SMTP_RETRY_ATTEMPTS = 'lots';
  const down = answers(503);
  await assert.rejects(() => deliverMail(mail, { fetchImpl: down.fetchImpl, initialDelayMs: 1 }), /503/);
  assert.strictEqual(down.calls.length, 3);

  delete process.env.SMTP_RETRY_ATTEMPTS;
  process.env.SMTP_USER = 'your-email@gmail.com';
  process.env.EMAIL_REPLY_TO = 'real@example.com';
  const alert = answers(200);
  assert.strictEqual(await sendDependencyReportEmail('s', 't', { fetchImpl: alert.fetchImpl }), true);
  assert.deepStrictEqual(JSON.parse(String(alert.calls[0].init.body)).to, ['real@example.com'], "setup's placeholder is not an address");

  print('Test 4: webhook signatures');
  const secretKey = Buffer.from('a-test-signing-key-of-some-length');
  const secret = 'whsec_' + secretKey.toString('base64');
  const now = new Date('2026-12-07T18:00:00Z');
  const stamp = String(now.getTime() / 1000);
  const payload = '{"type":"email.delivered"}';
  const sign = (content: string) => createHmac('sha256', secretKey).update(content).digest('base64');
  const good = sign(`msg_a.${stamp}.${payload}`);
  const signed = (signature: string, timestamp = stamp) =>
    new Headers({ 'svix-id': 'msg_a', 'svix-timestamp': timestamp, 'svix-signature': signature });
  assert.strictEqual(verifyResendSignature(payload, signed(`v1,${good}`), secret, now), true);
  assert.strictEqual(verifyResendSignature(payload, signed(`v1,AAAA v1,${good}`), secret, now), true, 'any of several');
  assert.strictEqual(verifyResendSignature(payload + ' ', signed(`v1,${good}`), secret, now), false, 'changed body');
  assert.strictEqual(verifyResendSignature(payload, signed(`v2,${good}`), secret, now), false);
  assert.strictEqual(verifyResendSignature(payload, signed(`v1,${good}`), 'whsec_' + Buffer.from('other').toString('base64'), now), false);
  assert.strictEqual(verifyResendSignature(payload, signed(`v1,${good}`), secret, new Date(now.getTime() + 6 * 60000)), false, 'too old');
  assert.strictEqual(verifyResendSignature(payload, new Headers(), secret, now), false);
  assert.strictEqual(verifyResendSignature(payload, signed(`v1,${good}`), 'whsec_', now), false, 'empty secret');

  print('Test 5: what a report records');
  db.exec(fs.readFileSync(path.join(process.cwd(), 'migrations', '029_santa_photo_signups.sql'), 'utf8'));
  for (const file of ['030_santa_photo_email_archive.js', '031_santa_photo_files.js', '032_santa_photo_gallery.js']) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    (require(path.join(process.cwd(), 'migrations', file)) as (database: Database.Database) => void)(db);
  }
  db.exec(fs.readFileSync(path.join(process.cwd(), 'migrations', '033_santa_photo_ended_links.sql'), 'utf8'));
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  (require(path.join(process.cwd(), 'migrations', '034_santa_photo_email_tracking.js')) as (database: Database.Database) => void)(db);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  (require(path.join(process.cwd(), 'migrations', '035_santa_photo_downloads.js')) as (database: Database.Database) => void)(db);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  (require(path.join(process.cwd(), 'migrations', '036_santa_photo_second_email.js')) as (database: Database.Database) => void)(db);
  const value = validateSignup({ firstName: 'Ann', lastName: 'Lee', email: 'a@b.com', phone: '5551234567', pictureNumber: '1' });
  assert.ok(value.ok);
  if (!value.ok) throw new Error('unreachable');
  const { id } = addSignup(db, value.value, '10.0.0.1');
  const row = () => listSignups(db)[0];
  const event = (type: string, emailId: string, extra: object = {}) => applyEmailEvent(db, { type, data: { email_id: emailId, ...extra } });

  setEmailStatus(db, id, 'sent', 'receipt_1');
  assert.strictEqual(event('email.delivered', 'receipt_1'), 1);
  assert.strictEqual(row().email_status, 'delivered');
  assert.strictEqual(event('email.complained', 'receipt_1'), 1);
  assert.deepStrictEqual([row().email_status, row().email_error], ['bounced', 'It arrived, but was marked as spam']);

  db.prepare("INSERT INTO santa_photo_files (signup_id, file) VALUES (?, 'x.jpg')").run(id);
  const first = renewPhotoLink(db, id) as string;
  setPhotoEmailStatus(db, id, first, 'sent', 'link_1');
  assert.strictEqual(event('email.bounced', 'link_1', { bounce: { type: 'Transient', subType: 'MailboxFull' } }), 1);
  assert.strictEqual(event('email.delivered', 'link_1'), 0, 'a late "delivered" does not hide a bounce');
  assert.deepStrictEqual([row().photo_email_status, row().photo_email_error], ['bounced', 'Mailbox full']);

  const second = renewPhotoLink(db, id) as string;
  assert.strictEqual(row().photo_email_error, null, 'a new link starts clean');
  setPhotoEmailStatus(db, id, second, 'sent', 'link_2');
  assert.strictEqual(event('email.bounced', 'link_1'), 0, 'a report about the replaced link is ignored');
  assert.strictEqual(row().photo_email_status, 'sent');
  event('email.bounced', 'link_2', { bounce: { message: 'x'.repeat(500) } });
  assert.strictEqual(row().photo_email_error?.length, 200);

  const reason = (bounce: object) => {
    event('email.bounced', 'link_2', { bounce });
    return row().photo_email_error;
  };
  const generic = { type: 'Permanent', subType: 'General', message: "The recipient's email provider sent a hard bounce message" };
  assert.strictEqual(reason({ ...generic, diagnosticCode: ['smtp; 550-5.1.1 The email account that you tried to reach does not exist.'] }), 'Bad email address: it does not exist');
  assert.strictEqual(reason({ diagnosticCode: ['smtp; 552 5.2.2 user is over quota'] }), 'Mailbox full');
  assert.strictEqual(reason({ ...generic, diagnosticCode: ['smtp; 550 5.7.1 blocked'] }), 'Rejected for good: check the email address');

  assert.strictEqual(event('email.opened', 'link_2'), 0);
  assert.strictEqual(event('email.bounced', 'unknown'), 0);
  assert.strictEqual(applyEmailEvent(db, null), 0);
  assert.strictEqual(applyEmailEvent(db, { type: 'email.bounced' }), 0);

  print('All tests passed');
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    db.close();
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(dbPath + suffix); } catch { /* not there */ }
    }
  });
