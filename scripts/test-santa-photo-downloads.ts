import assert from 'assert';
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import sharp from 'sharp';
import { createPhotoReadyEmail } from '../lib/email-service';
import {
  addSignup,
  allowPhotoAttempt,
  archiveAllActive,
  attachPhoto,
  deletePhotoFile,
  detectPhotoFormat,
  ensurePhotosDir,
  findPhotoByToken,
  getPhotoContact,
  isInside,
  listSignups,
  newPhotoFileName,
  PHOTO_LINK_DAYS,
  photoDownloadUrl,
  photoFilePath,
  removeArchivedPhotos,
  removePhoto,
  renewPhotoLink,
  setArchived,
  setPhotoEmailStatus,
  validateSignup,
} from '../lib/santa-photos';

function print(msg: string) {
  console.log('[test-santa-photo-downloads] ' + msg);
}

const tmpDir = path.join(process.cwd(), 'tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const dbPath = path.join(tmpDir, `test-santa-photo-downloads-${process.pid}.db`);
const photoDir = path.join(tmpDir, `test-santa-photo-files-${process.pid}`);
for (const suffix of ['', '-wal', '-shm']) {
  try { fs.unlinkSync(dbPath + suffix); } catch { /* not there */ }
}
const db = new Database(dbPath);

async function main() {
  // Test 1: migrations 029-031 apply cleanly, twice, and keep an old row working
  print('Test 1: migration 031');
  db.exec(fs.readFileSync(path.join(process.cwd(), 'migrations', '029_santa_photo_signups.sql'), 'utf8'));
  db.prepare(`INSERT INTO santa_photo_signups (first_name, last_name, email, phone, picture_number) VALUES ('Old', 'Row', 'o@x.com', '5551234567', '1')`).run();
  /* eslint-disable @typescript-eslint/no-require-imports */
  const migrate030 = require(path.join(process.cwd(), 'migrations', '030_santa_photo_email_archive.js')) as (d: Database.Database) => void;
  const migrate031 = require(path.join(process.cwd(), 'migrations', '031_santa_photo_files.js')) as (d: Database.Database) => void;
  /* eslint-enable @typescript-eslint/no-require-imports */
  migrate030(db);
  migrate031(db);
  migrate031(db);
  const columns = (db.prepare('PRAGMA table_info(santa_photo_signups)').all() as { name: string }[]).map((c) => c.name);
  for (const name of ['photo_file', 'photo_uploaded_at', 'photo_token_hash', 'photo_expires_at', 'photo_email_status']) {
    assert.ok(columns.includes(name), `${name} added`);
  }
  assert.strictEqual(listSignups(db)[0].photo_uploaded_at, null, 'an old row has no photo');
  db.prepare('DELETE FROM santa_photo_signups').run();
  print('Test 1 OK');

  const v = validateSignup({ firstName: 'Jo', lastName: 'Smith', email: 'jo@example.com', phone: '(555) 123-4567', pictureNumber: 'IMG_0423' });
  assert.ok(v.ok);
  if (!v.ok) throw new Error('unreachable');
  const id = addSignup(db, v.value, '10.0.0.1').id;
  const now = new Date('2026-12-05T20:00:00Z');

  // Test 2: the photo folder
  print('Test 2: photo folder');
  const saved = process.env.SANTA_PHOTOS_DIR;
  process.env.SANTA_PHOTOS_DIR = photoDir;
  assert.throws(() => ensurePhotosDir(), /not available/, 'a configured folder that is missing (disk not mounted) is not created');
  assert.ok(!fs.existsSync(photoDir), 'and nothing was made');
  fs.mkdirSync(photoDir);
  assert.strictEqual(ensurePhotosDir(), path.resolve(photoDir));
  assert.strictEqual(photoFilePath('../../etc/passwd'), null, 'only names this app made are paths');
  assert.strictEqual(photoFilePath('x.jpg'), null);
  const name = newPhotoFileName('jpg');
  assert.ok(photoFilePath(name)?.startsWith(path.resolve(photoDir)), 'a made name is inside the folder');
  assert.notStrictEqual(newPhotoFileName('jpg'), name, 'names are unique');
  // A folder under public/ would be served to everyone, bypassing the private link
  assert.strictEqual(isInside('/a/public', '/a/public'), true);
  assert.strictEqual(isInside('/a/public', '/a/public/uploads/x'), true);
  assert.strictEqual(isInside('/a/public', '/a/publicity'), false, 'a sibling with the same start is not inside');
  assert.strictEqual(isInside('/a/public', '/a/data'), false);
  assert.strictEqual(isInside('/a/public', '/a'), false);
  const publicDir = path.join(process.cwd(), 'public');
  if (fs.existsSync(publicDir)) {
    process.env.SANTA_PHOTOS_DIR = publicDir;
    assert.throws(() => ensurePhotosDir(), /public folder/, 'SANTA_PHOTOS_DIR inside public/ is refused');
    // A folder under public/ is refused as typed, even if it is really a link to another disk
    const sub = fs.readdirSync(publicDir, { withFileTypes: true }).find((entry) => entry.isDirectory());
    if (sub) {
      process.env.SANTA_PHOTOS_DIR = path.join(publicDir, sub.name);
      assert.throws(() => ensurePhotosDir(), /public folder/, 'a subfolder of public/ is refused');
    }
    process.env.SANTA_PHOTOS_DIR = photoDir;
  }
  // Deleting: a missing file is fine, a name this app did not make is refused, nothing to delete is fine
  assert.strictEqual(deletePhotoFile(newPhotoFileName('jpg')), true, 'already gone counts as deleted');
  assert.strictEqual(deletePhotoFile(null), true);
  assert.strictEqual(deletePhotoFile('../../../etc/passwd'), false, 'never a path');
  print('Test 2 OK');

  // Test 3: the real format decides, not the name or the claimed type
  print('Test 3: detectPhotoFormat');
  const make = (format: 'jpeg' | 'png' | 'webp' | 'gif') => sharp({ create: { width: 8, height: 8, channels: 3, background: '#c41e3a' } })[format]().toBuffer();
  assert.strictEqual(await detectPhotoFormat(await make('jpeg')), 'jpg');
  assert.strictEqual(await detectPhotoFormat(await make('png')), 'png');
  assert.strictEqual(await detectPhotoFormat(await make('webp')), 'webp');
  assert.strictEqual(await detectPhotoFormat(await make('gif')), null, 'GIF is not a photo format here');
  assert.strictEqual(await detectPhotoFormat(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')), null, 'SVG refused');
  assert.strictEqual(await detectPhotoFormat(Buffer.from('not a picture')), null);
  // A cut-off file has a good header but cannot be decoded; it must not replace a good original
  const noisy = (format: 'jpeg' | 'png') => sharp({ create: { width: 300, height: 300, channels: 3, background: '#808080', noise: { type: 'gaussian', mean: 128, sigma: 60 } } })[format]().toBuffer();
  for (const format of ['jpeg', 'png'] as const) {
    const whole = await noisy(format);
    assert.ok(await detectPhotoFormat(whole), `a whole ${format} is accepted`);
    assert.strictEqual(await detectPhotoFormat(whole.subarray(0, Math.floor(whole.length / 2))), null, `a cut-off ${format} is refused`);
  }
  print('Test 3 OK');

  // Test 4: attach, find by token, expire
  print('Test 4: attach and link lookup');
  const first = newPhotoFileName('jpg');
  fs.writeFileSync(path.join(photoDir, first), await make('jpeg'));
  const attached = attachPhoto(db, id, first, now);
  assert.ok(attached && attached.oldFile === null);
  assert.ok(/^[A-Za-z0-9_-]{43}$/.test(attached.token), 'a 256-bit token');
  const stored = db.prepare('SELECT photo_token_hash AS h FROM santa_photo_signups WHERE id = ?').get(id) as { h: string };
  assert.ok(stored.h && stored.h !== attached.token && !stored.h.includes(attached.token), 'only a hash is stored');
  const hit = findPhotoByToken(db, attached.token, now);
  assert.ok(hit.status === 'ok' && hit.file === first && hit.pictureNumber === 'IMG_0423');
  assert.strictEqual(findPhotoByToken(db, attached.token, now).status, 'ok', 'opening the link does not use it up');
  assert.strictEqual(findPhotoByToken(db, 'a'.repeat(43), now).status, 'invalid', 'unknown token');
  assert.strictEqual(findPhotoByToken(db, 'short', now).status, 'invalid', 'wrong shape');
  assert.strictEqual(findPhotoByToken(db, undefined, now).status, 'invalid', 'missing');
  const day = 24 * 60 * 60 * 1000;
  assert.strictEqual(findPhotoByToken(db, attached.token, new Date(now.getTime() + (PHOTO_LINK_DAYS - 1) * day)).status, 'ok', 'works until the last day');
  assert.strictEqual(findPhotoByToken(db, attached.token, new Date(now.getTime() + PHOTO_LINK_DAYS * day + 1000)).status, 'expired', 'expires');
  assert.strictEqual(attachPhoto(db, 9999, first, now), null, 'unknown sign-up');
  assert.deepStrictEqual(getPhotoContact(db, id), { email: 'jo@example.com', pictureNumber: 'IMG_0423' });
  assert.strictEqual(getPhotoContact(db, 9999), null);
  print('Test 4 OK');

  // Test 5: status, list never shows the file name or token, replace and renew kill the old link
  print('Test 5: status, list, replace, renew');
  setPhotoEmailStatus(db, id, attached.token, 'sent');
  const row = listSignups(db)[0];
  assert.strictEqual(row.photo_email_status, 'sent');
  assert.ok(row.photo_uploaded_at && row.photo_expires_at);
  assert.ok(!JSON.stringify(row).includes(attached.token) && !JSON.stringify(row).includes(first) && !('photo_token_hash' in row) && !('photo_file' in row), 'the list never exposes the file name or the token');
  const second = newPhotoFileName('png');
  fs.writeFileSync(path.join(photoDir, second), await make('png'));
  const replaced = attachPhoto(db, id, second, now);
  assert.ok(replaced && replaced.oldFile === first, 'the replaced file is handed back to delete');
  assert.strictEqual(findPhotoByToken(db, attached.token, now).status, 'invalid', 'a replaced photo\'s old link stops working');
  assert.strictEqual(findPhotoByToken(db, replaced.token, now).status, 'ok');
  assert.strictEqual(deletePhotoFile(replaced.oldFile), true);
  assert.ok(!fs.existsSync(path.join(photoDir, first)), 'old file deleted');
  const statusNow = () => (db.prepare('SELECT photo_email_status AS s FROM santa_photo_signups WHERE id = ?').get(id) as { s: string | null }).s;
  assert.strictEqual(statusNow(), 'pending', 'a replaced photo waits for its new email');
  setPhotoEmailStatus(db, id, attached.token, 'failed');
  assert.strictEqual(statusNow(), 'pending', 'a slow send of the OLD link cannot overwrite the new link\'s status');
  setPhotoEmailStatus(db, id, replaced.token, 'sent');
  assert.strictEqual(statusNow(), 'sent', 'the current link\'s result is recorded');
  const later = new Date(now.getTime() + 20 * day);
  const renewed = renewPhotoLink(db, id, later);
  assert.ok(renewed);
  assert.strictEqual(findPhotoByToken(db, replaced.token, later).status, 'invalid', 'resend kills the old link');
  assert.strictEqual(findPhotoByToken(db, renewed, new Date(later.getTime() + 29 * day)).status, 'ok', 'resend gives 30 more days');
  assert.strictEqual(renewPhotoLink(db, 9999), null, 'no such sign-up');
  assert.strictEqual(renewPhotoLink(db, addSignup(db, v.value, '10.0.0.2').id), null, 'no photo, nothing to link');
  print('Test 5 OK');

  // Test 6: remove one photo, and the photos of archived sign-ups
  print('Test 6: remove');
  assert.strictEqual(removePhoto(db, id, () => false), 'failed', 'a file that cannot be deleted is reported');
  assert.strictEqual(findPhotoByToken(db, renewed, later).status, 'ok', 'and its record is kept so it can be retried');
  assert.ok(fs.existsSync(path.join(photoDir, second)));
  assert.strictEqual(removePhoto(db, id), 'removed');
  assert.strictEqual(removePhoto(db, id), 'none', 'nothing left to remove');
  assert.strictEqual(findPhotoByToken(db, renewed, later).status, 'invalid', 'a removed photo\'s link stops working');
  assert.ok(!fs.existsSync(path.join(photoDir, second)), 'the file is deleted');
  setPhotoEmailStatus(db, id, renewed, 'sent');
  assert.strictEqual(statusNow(), null, 'a late send result cannot bring a removed photo back');
  assert.strictEqual(listSignups(db).find((r) => r.id === id)?.photo_uploaded_at, null);

  const a = addSignup(db, v.value, '10.0.0.3').id;
  const b = addSignup(db, v.value, '10.0.0.3').id;
  const fa = newPhotoFileName('jpg');
  const fb = newPhotoFileName('jpg');
  fs.writeFileSync(path.join(photoDir, fa), 'x');
  fs.writeFileSync(path.join(photoDir, fb), 'x');
  const ta = attachPhoto(db, a, fa, now);
  const tb = attachPhoto(db, b, fb, now);
  assert.ok(ta && tb);
  setArchived(db, a, true);
  assert.deepStrictEqual(removeArchivedPhotos(db, () => false), { deleted: 0, failed: 1 }, 'failed deletes are counted');
  assert.strictEqual(findPhotoByToken(db, ta.token, now).status, 'ok', 'and keep their records for a retry');
  assert.deepStrictEqual(removeArchivedPhotos(db), { deleted: 1, failed: 0 }, 'only the archived sign-up\'s photo');
  assert.ok(!fs.existsSync(path.join(photoDir, fa)) && fs.existsSync(path.join(photoDir, fb)), 'only that file is deleted');
  assert.strictEqual(findPhotoByToken(db, ta.token, now).status, 'invalid');
  assert.strictEqual(findPhotoByToken(db, tb.token, now).status, 'ok', 'active sign-ups keep theirs');
  assert.ok(listSignups(db, { archived: true }).some((r) => r.id === a), 'the archived sign-up itself stays');
  assert.strictEqual(archiveAllActive(db) >= 1, true);
  print('Test 6 OK');

  // Test 7: the link and the email
  print('Test 7: link and email');
  assert.strictEqual(photoDownloadUrl('https://show.example.com/', 'tok'), 'https://show.example.com/santa-photos/download?token=tok');
  const mail = createPhotoReadyEmail("Joe's <b>Lights</b>", 'IMG_0423', 'https://show.example.com/santa-photos/download?token=abc&x=1', PHOTO_LINK_DAYS);
  assert.ok(mail.text.includes('https://show.example.com/santa-photos/download?token=abc&x=1'), 'the plain-text link is as made');
  assert.ok(mail.html.includes('token=abc&amp;x=1'), 'the HTML link is escaped');
  assert.ok(!mail.html.includes('<b>Lights</b>'), 'site name escaped');
  assert.ok(mail.text.includes(String(PHOTO_LINK_DAYS)) && mail.text.includes('IMG_0423'));
  assert.ok(!/Smith|555|example\.com\/?$/.test(mail.text.replace(/https:\/\/show\.example\.com\S*/g, '')), 'no name or phone goes into the message');
  assert.ok(!createPhotoReadyEmail('Lights\r\nBcc: x@y.com', '7', 'https://x.test', 30).subject.includes('\n'), 'no line break in the subject');
  print('Test 7 OK');

  // Test 8: the per-IP limit on opening and downloading
  print('Test 8: allowPhotoAttempt');
  const t0 = 1_000_000;
  for (let i = 0; i < 30; i += 1) assert.ok(allowPhotoAttempt('9.9.9.9', t0), `attempt ${i + 1} allowed`);
  assert.strictEqual(allowPhotoAttempt('9.9.9.9', t0 + 1000), false, 'the 31st is refused');
  assert.ok(allowPhotoAttempt('8.8.8.8', t0 + 1000), 'another visitor is not affected');
  assert.ok(allowPhotoAttempt('9.9.9.9', t0 + 11 * 60 * 1000), 'allowed again after the window');
  print('Test 8 OK');

  if (saved === undefined) delete process.env.SANTA_PHOTOS_DIR; else process.env.SANTA_PHOTOS_DIR = saved;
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
    fs.rmSync(photoDir, { recursive: true, force: true });
  });
