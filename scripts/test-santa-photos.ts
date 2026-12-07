import assert from 'assert';
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { formatPhone } from '../lib/phone-format';
import { createPhotoReceiptEmail } from '../lib/email-service';
import {
  addSignup,
  archiveAllActive,
  RECEIPT_EMAILS_PER_DAY,
  setArchived,
  setEmailStatus,
  countRecentSignups,
  listSignups,
  SIGNUPS_PER_IP_PER_HOUR,
  signupsToCsv,
  updateSignup,
  validateSignup,
} from '../lib/santa-photos';

function print(msg: string) {
  console.log('[test-santa-photos] ' + msg);
}

const tmpDir = path.join(process.cwd(), 'tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const dbPath = path.join(tmpDir, `test-santa-photos-${process.pid}.db`);
if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
const db = new Database(dbPath);

const good = {
  firstName: 'Jo',
  lastName: "O'Neil-Smith",
  email: 'Jo.Smith@Example.com',
  phone: '(555) 123-4567',
  pictureNumber: 'IMG_0423',
};

function errorsFor(change: Record<string, unknown>): string[] {
  const result = validateSignup({ ...good, ...change });
  assert.strictEqual(result.ok, false, `expected rejection for ${JSON.stringify(change)}`);
  return result.ok ? [] : result.errors;
}

try {
  // Test 1: the migration applies cleanly twice
  print('Test 1: migrations 029 to 032');
  const migration = fs.readFileSync(path.join(process.cwd(), 'migrations', '029_santa_photo_signups.sql'), 'utf8');
  db.exec(migration);
  db.exec(migration);
  // A sign-up saved before 030 must come through it untouched, with no email status and not archived
  db.prepare(`INSERT INTO santa_photo_signups (first_name, last_name, email, phone, picture_number) VALUES ('Old', 'Row', 'o@x.com', '5551234567', '1')`).run();
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const migrate030 = require(path.join(process.cwd(), 'migrations', '030_santa_photo_email_archive.js')) as (database: Database.Database) => void;
  migrate030(db);
  migrate030(db);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const migrate031 = require(path.join(process.cwd(), 'migrations', '031_santa_photo_files.js')) as (database: Database.Database) => void;
  migrate031(db);
  migrate031(db);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const migrate032 = require(path.join(process.cwd(), 'migrations', '032_santa_photo_gallery.js')) as (database: Database.Database) => void;
  migrate032(db);
  migrate032(db);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  (require(path.join(process.cwd(), 'migrations', '034_santa_photo_email_tracking.js')) as (database: Database.Database) => void)(db);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  (require(path.join(process.cwd(), 'migrations', '035_santa_photo_downloads.js')) as (database: Database.Database) => void)(db);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  (require(path.join(process.cwd(), 'migrations', '036_santa_photo_second_email.js')) as (database: Database.Database) => void)(db);
  const columns = (db.prepare('PRAGMA table_info(santa_photo_signups)').all() as { name: string }[]).map((c) => c.name);
  assert.deepStrictEqual(columns, ['id', 'first_name', 'last_name', 'email', 'phone', 'picture_number', 'ip_address', 'created_at', 'email_status', 'archived_at', 'photo_file', 'photo_uploaded_at', 'photo_token_hash', 'photo_expires_at', 'photo_email_status', 'email_message_id', 'email_error', 'photo_email_message_id', 'photo_email_error', 'photo_opened_at', 'second_email']);
  const old = db.prepare('SELECT email_status, archived_at FROM santa_photo_signups WHERE first_name = ?').get('Old') as Record<string, unknown>;
  assert.deepStrictEqual({ ...old }, { email_status: null, archived_at: null }, 'old rows keep working');
  db.prepare('DELETE FROM santa_photo_signups').run();
  print('Test 1 OK');

  // Test 2: good input is accepted and tidied
  print('Test 2: validateSignup accepts good input');
  const ok = validateSignup({ ...good, firstName: '  José  ' });
  assert.ok(ok.ok);
  if (ok.ok) {
    assert.strictEqual(ok.value.firstName, 'José', 'trimmed, accents kept');
    assert.strictEqual(ok.value.lastName, "O'Neil-Smith");
    assert.strictEqual(ok.value.email, 'jo.smith@example.com', 'email lower-cased, dots kept');
    assert.strictEqual(ok.value.phone, '(555) 123-4567');
    assert.strictEqual(ok.value.pictureNumber, 'IMG_0423');
  }
  const curly = validateSignup({ ...good, lastName: 'O’Neil' });
  assert.ok(curly.ok && curly.value.lastName === "O'Neil", 'curly apostrophe from a phone is accepted and stored plain');
  for (const address of ['jo+santa@gmail.com', 'mary-xmas@yahoo.com', 'x+y@outlook.com', 'a+b@icloud.com']) {
    const r = validateSignup({ ...good, email: address });
    assert.ok(r.ok && r.value.email === address, `${address} kept as typed`);
  }
  print('Test 2 OK');

  // Test 3: every field is required and bad values are rejected
  print('Test 3: validateSignup rejects bad input');
  for (const key of Object.keys(good)) {
    assert.ok(errorsFor({ [key]: '' }).length >= 1, `${key} required`);
    assert.ok(errorsFor({ [key]: undefined }).length >= 1, `${key} missing`);
    assert.ok(errorsFor({ [key]: 42 }).length >= 1, `${key} must be a string`);
  }
  assert.ok(errorsFor({ firstName: 'x'.repeat(51) })[0].includes('50'), 'name too long');
  assert.ok(errorsFor({ firstName: 'Bob123' })[0].includes('invalid'), 'digits in name');
  assert.ok(errorsFor({ lastName: '<b>' }).length >= 1, 'markup only in name');
  assert.ok(errorsFor({ email: 'not-an-email' })[0].includes('email'));
  assert.ok(errorsFor({ email: 'a@b.com\r\nBcc: x@y.com' })[0].includes('email'), 'header injection');
  assert.ok(errorsFor({ phone: '12345' })[0].includes('phone'), 'too few digits');
  assert.ok(errorsFor({ phone: 'call me' })[0].includes('phone'), 'letters in phone');
  assert.ok(errorsFor({ pictureNumber: 'x'.repeat(21) })[0].includes('Picture'), 'picture number too long');
  assert.ok(errorsFor({ pictureNumber: '=cmd|x' })[0].includes('Picture'), 'picture number symbols');
  const all = validateSignup({});
  assert.ok(!all.ok && all.errors.length === 5, 'an empty form lists all five fields');
  print('Test 3 OK');

  // Test 4: markup is stripped, not stored
  print('Test 4: markup stripped');
  const stripped = validateSignup({ ...good, firstName: 'Ann<script>alert(1)</script>' });
  assert.ok(stripped.ok && stripped.value.firstName === 'Ann', 'script tag removed');
  print('Test 4 OK');

  // Test 5: insert, list in picture-number order, per-IP hourly count
  print('Test 5: storage and rate count');
  const v = validateSignup(good);
  assert.ok(v.ok);
  if (!v.ok) throw new Error('unreachable');
  const first = addSignup(db, v.value, '10.0.0.1').id;
  const second = addSignup(db, { ...v.value, firstName: 'Second' }, '10.0.0.1').id;
  const third = addSignup(db, v.value, '10.0.0.2').id;
  assert.ok(second > first);
  assert.deepStrictEqual(listSignups(db).map((r) => r.id), [first, second, third], 'same picture number: oldest first');
  assert.strictEqual(countRecentSignups(db, '10.0.0.1'), 2);
  assert.strictEqual(countRecentSignups(db, '10.0.0.3'), 0);
  db.prepare(`UPDATE santa_photo_signups SET created_at = datetime('now', '-2 hours') WHERE id = ?`).run(first);
  assert.strictEqual(countRecentSignups(db, '10.0.0.1'), 1, 'older than an hour does not count');
  assert.ok(SIGNUPS_PER_IP_PER_HOUR >= 1);
  print('Test 5 OK');

  // Test 5c: receipt email status and the daily limit
  print('Test 5c: email status and daily cap');
  const statusOf = (id: number) => (db.prepare('SELECT email_status AS s FROM santa_photo_signups WHERE id = ?').get(id) as { s: string | null }).s;
  assert.strictEqual(statusOf(first), 'pending', 'a new sign-up waits for its email');
  setEmailStatus(db, first, 'sent');
  assert.strictEqual(statusOf(first), 'sent');
  db.prepare('DELETE FROM santa_photo_signups').run();
  const today = new Date('2026-12-05T20:00:00Z');
  const insertToday = db.prepare(`INSERT INTO santa_photo_signups (first_name, last_name, email, phone, picture_number, email_status, created_at) VALUES ('A', 'B', 'a@b.com', '5551234567', '1', 'sent', '2026-12-05 10:00:00')`);
  db.transaction(() => { for (let i = 0; i < RECEIPT_EMAILS_PER_DAY - 1; i += 1) insertToday.run(); })();
  const lastAllowed = addSignup(db, v.value, '10.0.0.9', today);
  assert.strictEqual(lastAllowed.sendEmail, true, 'the last email under the limit is sent');
  // The row is stamped with the database clock; move it to the pretend day so it counts toward that day
  db.prepare(`UPDATE santa_photo_signups SET created_at = '2026-12-05 19:00:00' WHERE id = ?`).run(lastAllowed.id);
  const overCap = addSignup(db, v.value, '10.0.0.9', today);
  assert.strictEqual(overCap.sendEmail, false, 'past the limit the sign-up is saved without an email');
  assert.strictEqual(statusOf(overCap.id), 'skipped');
  assert.strictEqual(addSignup(db, v.value, '10.0.0.9', new Date('2026-12-06T08:00:00Z')).sendEmail, true, 'the limit starts over the next day');
  db.prepare('DELETE FROM santa_photo_signups').run();
  print('Test 5c OK');

  // Test 5d: archiving
  print('Test 5d: archive and restore');
  const a = addSignup(db, v.value, '10.0.0.1').id;
  const b = addSignup(db, { ...v.value, firstName: 'Bee' }, '10.0.0.1').id;
  const c = addSignup(db, { ...v.value, firstName: 'Cee' }, '10.0.0.1').id;
  assert.strictEqual(setArchived(db, b, true), true);
  assert.deepStrictEqual(listSignups(db).map((r) => r.id), [a, c], 'archived rows leave the active list');
  assert.deepStrictEqual(listSignups(db, { archived: true }).map((r) => r.id), [b], 'and show in the archive');
  assert.ok(listSignups(db, { archived: true })[0].archived_at, 'archived_at is set');
  assert.strictEqual(setArchived(db, b, true), true, 'archiving twice is harmless');
  assert.strictEqual(setArchived(db, 9999, true), false, 'unknown id');
  assert.strictEqual(setArchived(db, 9999, false), false, 'unknown id on restore');
  assert.strictEqual(setArchived(db, b, false), true);
  assert.deepStrictEqual(listSignups(db).map((r) => r.id), [a, b, c], 'restored rows come back');
  const extra = ['10', '2', 'B7', '1', 'a3'].map((n) => addSignup(db, { ...v.value, pictureNumber: n }, '10.0.0.1').id);
  assert.deepStrictEqual(
    listSignups(db).filter((r) => extra.includes(r.id)).map((r) => r.picture_number),
    ['1', '2', '10', 'a3', 'B7'],
    'numbers by value, then other labels A-Z'
  );
  for (const id of extra) db.prepare('DELETE FROM santa_photo_signups WHERE id = ?').run(id);
  // Correcting a sign-up changes its details and nothing else
  const fixed = validateSignup({ ...good, firstName: 'Fixed', pictureNumber: '77' });
  assert.ok(fixed.ok);
  if (fixed.ok) {
    assert.strictEqual(updateSignup(db, a, fixed.value), true);
    assert.strictEqual(updateSignup(db, 999999, fixed.value), false, 'unknown id');
  }
  const edited = listSignups(db).find((r) => r.id === a);
  assert.ok(edited && edited.first_name === 'Fixed' && edited.picture_number === '77', 'details changed');
  assert.ok(listSignups(db).some((r) => r.id === c && r.first_name === 'Cee'), 'other sign-ups untouched');
  assert.strictEqual(archiveAllActive(db), 3, 'archive all counts what it moved');
  assert.deepStrictEqual(listSignups(db), [], 'nothing active');
  assert.strictEqual(listSignups(db, { archived: true }).length, 3);
  assert.strictEqual(archiveAllActive(db), 0, 'nothing left to archive');
  assert.ok(!signupsToCsv(listSignups(db)).includes('Bee'), 'the active CSV leaves archived rows out');
  assert.ok(signupsToCsv(listSignups(db, { archived: true })).includes('Bee'), 'the archive CSV has them');
  db.prepare('DELETE FROM santa_photo_signups').run();
  print('Test 5d OK');

  // Test 5e: the receipt email has fixed wording plus the picture number only
  print('Test 5e: createPhotoReceiptEmail');
  const mail = createPhotoReceiptEmail("Joe's <b>Lights</b>", 'IMG_0423');
  assert.ok(mail.subject.includes('Pictures with Santa'));
  assert.ok(mail.text.includes('IMG_0423') && mail.html.includes('IMG_0423'), 'picture number shown');
  assert.ok(!mail.html.includes('<b>Lights</b>'), 'site name is escaped in the HTML');
  assert.ok(!/Smith|Neil|555|example\.com/.test(mail.text + mail.html), 'no name, phone or email goes into the message');
  assert.ok(!createPhotoReceiptEmail('Lights\r\nBcc: x@y.com', '7').subject.includes('\n'), 'no line break in the subject');
  assert.ok(createPhotoReceiptEmail('', '7').text.includes('our light show'), 'falls back when there is no site name');
  print('Test 5e OK');

  // Test 5b: the phone box formats as the visitor types
  print('Test 5b: formatPhone');
  const typed: Record<string, string> = {
    '': '', '5': '(5', '555': '(555', '5551': '(555) 1', '555123': '(555) 123', '5551234': '(555) 123-4',
    '5551234567': '(555) 123-4567', '555-123-4567': '(555) 123-4567', '(555) 123-4567': '(555) 123-4567',
    '(555) ': '(555', '(555) 1': '(555) 1', '+44 20 7946 0958': '+44 20 7946 0958', '15551234567': '15551234567',
  };
  for (const [input, expected] of Object.entries(typed)) assert.strictEqual(formatPhone(input), expected, `"${input}"`);
  assert.ok(validateSignup({ ...good, phone: formatPhone('5551234567') }).ok, 'a formatted number passes validation');
  print('Test 5b OK');

  // Test 6: CSV quoting and formula protection
  print('Test 6: signupsToCsv');
  const rows = [
    { id: 1, first_name: 'Ann', last_name: 'Say "hi", ok', email: 'a@b.com', phone: '555 123 4567', picture_number: '12', created_at: '2026-12-01 18:00:00', email_status: 'sent' as const, archived_at: null, photo_count: 0, photo_expires_at: null, photo_email_status: null },
    { id: 2, first_name: '=HYPERLINK("x")', last_name: '+1', email: '@x', phone: '-5', picture_number: '7', created_at: '2026-12-01 19:00:00', email_status: null, archived_at: null, photo_count: 0, photo_expires_at: null, photo_email_status: null },
  ];
  const csv = signupsToCsv(rows);
  const lines = csv.replace(/^﻿/, '').trimEnd().split('\r\n');
  assert.ok(csv.startsWith('﻿'), 'BOM for Excel');
  assert.strictEqual(lines[0], '"Picture number","First name","Last name","Email","Second email","Phone","Signed up"');
  assert.ok(lines[1].startsWith('"12","Ann","Say ""hi"", ok","a@b.com","","555 123 4567","'), lines[1]);
  assert.ok(lines[2].startsWith(`"7","'=HYPERLINK(""x"")","'+1","'@x","","'-5","`), lines[2]);
  assert.strictEqual(signupsToCsv([]).replace(/^﻿/, ''), '"Picture number","First name","Last name","Email","Second email","Phone","Signed up"\r\n', 'header only when empty');
  print('Test 6 OK');

  print('All tests passed');
} finally {
  db.close();
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(dbPath + suffix); } catch { /* not there */ }
  }
}
