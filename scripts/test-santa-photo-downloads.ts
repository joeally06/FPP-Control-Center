import assert from 'assert';
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import sharp from 'sharp';
import { createPhotoReadyEmail } from '../lib/email-service';
import {
  addPhoto,
  addSignup,
  allowPhotoAttempt,
  deleteArchivedYear,
  deletePhotoFile,
  detectPhotoFormat,
  ensurePhotosDir,
  findPhotoByToken,
  getPhotoContact,
  isInside,
  listArchiveYears,
  listSignups,
  makePhotoThumbnail,
  markPhotoDownloaded,
  markPhotoPageOpened,
  newPhotoFileName,
  parseYear,
  PHOTO_LINK_DAYS,
  PHOTO_THUMB_PIXELS,
  PHOTO_LINK_MESSAGES,
  PHOTOS_PER_SIGNUP_MAX,
  photoDownloadUrl,
  photoFilePath,
  removeArchivedPhotos,
  removePhotos,
  renewPhotoLink,
  setArchived,
  setPhotoEmailStatus,
  signupYear,
  validateSignup,
  yearBounds,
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

const day = 24 * 60 * 60 * 1000;

async function main() {
  // Test 1: migrations 029-032 apply cleanly, twice, and a photo saved the old way moves into the new table
  print('Test 1: migration 032');
  db.exec(fs.readFileSync(path.join(process.cwd(), 'migrations', '029_santa_photo_signups.sql'), 'utf8'));
  db.prepare(`INSERT INTO santa_photo_signups (first_name, last_name, email, phone, picture_number) VALUES ('Old', 'Row', 'o@x.com', '5551234567', '1')`).run();
  db.prepare(`INSERT INTO santa_photo_signups (first_name, last_name, email, phone, picture_number) VALUES ('Had', 'Photo', 'h@x.com', '5551234567', '2')`).run();
  /* eslint-disable @typescript-eslint/no-require-imports */
  const migrate = (name: string) => require(path.join(process.cwd(), 'migrations', name)) as (d: Database.Database) => void;
  /* eslint-enable @typescript-eslint/no-require-imports */
  migrate('030_santa_photo_email_archive.js')(db);
  migrate('031_santa_photo_files.js')(db);
  const legacyFile = '11111111-2222-3333-4444-555555555555.jpg';
  db.prepare(`UPDATE santa_photo_signups SET photo_file = ?, photo_uploaded_at = '2026-12-01 10:00:00' WHERE picture_number = '2'`).run(legacyFile);
  migrate('032_santa_photo_gallery.js')(db);
  migrate('032_santa_photo_gallery.js')(db);
  migrate('034_santa_photo_email_tracking.js')(db);
  migrate('034_santa_photo_email_tracking.js')(db);
  migrate('035_santa_photo_downloads.js')(db);
  migrate('035_santa_photo_downloads.js')(db);
  migrate('036_santa_photo_second_email.js')(db);
  migrate('036_santa_photo_second_email.js')(db);
  const ended033 = fs.readFileSync(path.join(process.cwd(), 'migrations', '033_santa_photo_ended_links.sql'), 'utf8');
  db.exec(ended033);
  db.exec(ended033); // safe to run twice
  const files = db.prepare('SELECT signup_id, file FROM santa_photo_files').all() as { signup_id: number; file: string }[];
  assert.strictEqual(files.length, 1, 'only the sign-up that had a photo gets a row, and running twice adds no second');
  assert.strictEqual(files[0].file, legacyFile);
  const counts = Object.fromEntries(listSignups(db).map((r) => [r.picture_number, r.photo_count]));
  assert.deepStrictEqual(counts, { '1': 0, '2': 1 }, 'the list counts photos');
  db.prepare('DELETE FROM santa_photo_files').run();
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
  // A cut-off file has a good header but cannot be decoded; it must not be stored
  const noisy = (format: 'jpeg' | 'png') => sharp({ create: { width: 300, height: 300, channels: 3, background: '#808080', noise: { type: 'gaussian', mean: 128, sigma: 60 } } })[format]().toBuffer();
  for (const format of ['jpeg', 'png'] as const) {
    const whole = await noisy(format);
    assert.ok(await detectPhotoFormat(whole), `a whole ${format} is accepted`);
    assert.strictEqual(await detectPhotoFormat(whole.subarray(0, Math.floor(whole.length / 2))), null, `a cut-off ${format} is refused`);
  }
  print('Test 3 OK');

  // Test 3b: the preview shown on the download page
  print('Test 3b: makePhotoThumbnail');
  const wide = path.join(photoDir, newPhotoFileName('jpg'));
  // A phone photo: stored sideways with an orientation tag that says "turn 90 degrees" (shown as 600 wide, 1200 tall)
  fs.writeFileSync(wide, await sharp({ create: { width: 1200, height: 600, channels: 3, background: '#c41e3a' } }).jpeg().withMetadata({ orientation: 6 }).toBuffer());
  const thumb = await makePhotoThumbnail(wide);
  const thumbInfo = await sharp(thumb).metadata();
  assert.strictEqual(thumbInfo.format, 'jpeg', 'always a JPEG');
  assert.deepStrictEqual([thumbInfo.width, thumbInfo.height], [PHOTO_THUMB_PIXELS / 2, PHOTO_THUMB_PIXELS], 'upright, longest side is the preview size');
  assert.ok(thumb.length < 100_000, 'a small file, nowhere near the size of an original');
  const tiny = path.join(photoDir, newPhotoFileName('png'));
  fs.writeFileSync(tiny, await make('png'));
  const tinyInfo = await sharp(await makePhotoThumbnail(tiny)).metadata();
  assert.deepStrictEqual([tinyInfo.width, tinyInfo.height], [8, 8], 'a small picture is not blown up');
  await assert.rejects(makePhotoThumbnail(path.join(photoDir, 'missing.jpg')), 'a missing file is an error the route turns into 503');
  print('Test 3b OK');

  // Test 4: several photos, one link that opens all of them
  print('Test 4: add photos and the one link');
  const store = async (format: 'jpeg' | 'png' = 'jpeg') => {
    const file = newPhotoFileName(format === 'jpeg' ? 'jpg' : 'png');
    fs.writeFileSync(path.join(photoDir, file), await make(format));
    return file;
  };
  assert.strictEqual(renewPhotoLink(db, id, now), null, 'no photos, nothing for a link to open');
  const a1 = await store();
  const a2 = await store('png');
  const a3 = await store();
  assert.strictEqual(addPhoto(db, id, a1), 'ok');
  assert.strictEqual(addPhoto(db, id, a2), 'ok');
  assert.strictEqual(addPhoto(db, id, a3), 'ok');
  assert.strictEqual(listSignups(db)[0].photo_count, 3);
  assert.strictEqual(listSignups(db)[0].photo_email_status, null, 'adding photos sends nothing: no link yet');
  assert.strictEqual(findPhotoByToken(db, 'a'.repeat(43), now).status, 'invalid');
  const token = renewPhotoLink(db, id, now);
  assert.ok(token && /^[A-Za-z0-9_-]{43}$/.test(token), 'a 256-bit token');
  const stored1 = db.prepare('SELECT photo_token_hash AS h FROM santa_photo_signups WHERE id = ?').get(id) as { h: string };
  assert.ok(stored1.h && stored1.h !== token && !stored1.h.includes(token), 'only a hash is stored');
  const opened = findPhotoByToken(db, token, now);
  assert.ok(opened.status === 'ok' && opened.pictureNumber === 'IMG_0423');
  if (opened.status !== 'ok') throw new Error('unreachable');
  assert.deepStrictEqual(opened.photos.map((p) => p.file), [a1, a2, a3], 'one link opens every photo, oldest first');
  assert.strictEqual(findPhotoByToken(db, token, now).status, 'ok', 'opening the link does not use it up');
  assert.strictEqual(findPhotoByToken(db, 'short', now).status, 'invalid', 'wrong shape');
  assert.strictEqual(findPhotoByToken(db, undefined, now).status, 'invalid', 'missing');
  assert.strictEqual(findPhotoByToken(db, token, new Date(now.getTime() + (PHOTO_LINK_DAYS - 1) * day)).status, 'ok', 'works until the last day');
  assert.strictEqual(findPhotoByToken(db, token, new Date(now.getTime() + PHOTO_LINK_DAYS * day + 1000)).status, 'expired', 'expires');
  assert.deepStrictEqual(getPhotoContact(db, id), { email: 'jo@example.com', pictureNumber: 'IMG_0423' });
  assert.strictEqual(getPhotoContact(db, 9999), null);
  const row = listSignups(db)[0];
  assert.ok(!JSON.stringify(row).includes(token) && !JSON.stringify(row).includes(a1) && !('photo_token_hash' in row) && !('photo_file' in row), 'the list never exposes a file name or the token');

  // A photo added later joins the link the visitor already has
  const a4 = await store();
  assert.strictEqual(addPhoto(db, id, a4), 'ok');
  const after = findPhotoByToken(db, token, now);
  assert.ok(after.status === 'ok' && after.photos.length === 4, 'the same link now shows 4 photos');

  // Another sign-up's link never opens these photos
  const other = addSignup(db, v.value, '10.0.0.2').id;
  const b1 = await store();
  assert.strictEqual(addPhoto(db, other, b1), 'ok');
  const otherToken = renewPhotoLink(db, other, now);
  const otherOpened = findPhotoByToken(db, otherToken, now);
  assert.ok(otherOpened.status === 'ok' && otherOpened.photos.length === 1 && otherOpened.photos[0].file === b1);
  assert.ok(after.status === 'ok' && !after.photos.some((p) => p.file === b1), 'a link only opens its own sign-up\'s photos');

  // The limit and unknown sign-ups
  let last = 'ok';
  for (let i = 0; i < PHOTOS_PER_SIGNUP_MAX - 4; i += 1) last = addPhoto(db, id, await store());
  assert.strictEqual(last, 'ok');
  assert.strictEqual(listSignups(db).find((r) => r.id === id)?.photo_count, PHOTOS_PER_SIGNUP_MAX);
  assert.strictEqual(addPhoto(db, id, await store()), 'full', `the ${PHOTOS_PER_SIGNUP_MAX + 1}th photo is refused`);
  assert.strictEqual(addPhoto(db, 9999, await store()), 'missing', 'unknown sign-up');
  print('Test 4 OK');

  // Test 5: link status, and resend kills the old link
  print('Test 5: status and resend');
  const statusNow = () => (db.prepare('SELECT photo_email_status AS s FROM santa_photo_signups WHERE id = ?').get(id) as { s: string | null }).s;
  assert.strictEqual(statusNow(), 'pending', 'asking for a link marks it as being sent');
  setPhotoEmailStatus(db, id, token, 'sent');
  assert.strictEqual(statusNow(), 'sent');
  // "Send only if there is no link yet" (the page's automatic first send) leaves an existing link alone
  assert.strictEqual(renewPhotoLink(db, id, now, { onlyIfNoLink: true }), null, 'a second page finishing an upload sends nothing');
  assert.strictEqual(findPhotoByToken(db, token, now).status, 'ok', 'and the first link still works');
  assert.strictEqual(statusNow(), 'sent');
  const later = new Date(now.getTime() + 20 * day);
  const renewed = renewPhotoLink(db, id, later);
  assert.ok(renewed && renewed !== token);
  assert.strictEqual(findPhotoByToken(db, token, later).status, 'replaced', 'resend kills the old link, and says it was replaced');
  assert.strictEqual(findPhotoByToken(db, renewed, new Date(later.getTime() + 29 * day)).status, 'ok', 'resend gives 30 more days');
  assert.strictEqual(statusNow(), 'pending');
  setPhotoEmailStatus(db, id, token, 'failed');
  assert.strictEqual(statusNow(), 'pending', 'a slow send of the OLD link cannot overwrite the new link\'s status');
  setPhotoEmailStatus(db, id, renewed, 'sent');
  assert.strictEqual(statusNow(), 'sent', 'the current link\'s result is recorded');
  assert.strictEqual(renewPhotoLink(db, 9999), null, 'no such sign-up');
  print('Test 5 OK');

  // Test 6: remove all of a sign-up's photos
  print('Test 6: removePhotos');
  assert.strictEqual(removePhotos(db, id, () => false), 'failed', 'files that cannot be deleted are reported');
  assert.strictEqual(listSignups(db).find((r) => r.id === id)?.photo_count, PHOTOS_PER_SIGNUP_MAX, 'and their records are kept so it can be retried');
  assert.strictEqual(findPhotoByToken(db, renewed, later).status, 'ok');
  const recorded = (db.prepare('SELECT file FROM santa_photo_files WHERE signup_id = ?').all(id) as { file: string }[]).map((r) => r.file);
  assert.strictEqual(recorded.length, PHOTOS_PER_SIGNUP_MAX);
  // The first file "cannot be deleted"; every other one really is
  const failFirst = (() => { let first = true; return (file: string) => { if (first) { first = false; return false; } return deletePhotoFile(file); }; })();
  assert.strictEqual(removePhotos(db, id, failFirst), 'failed');
  assert.strictEqual(listSignups(db).find((r) => r.id === id)?.photo_count, 1, 'the ones that could be deleted are gone, the other is kept');
  const stillOpen = findPhotoByToken(db, renewed, later);
  assert.ok(stillOpen.status === 'ok' && stillOpen.photos.length === 1, 'the link stays while a photo is left');
  assert.strictEqual(removePhotos(db, id), 'removed');
  assert.strictEqual(removePhotos(db, id), 'none', 'nothing left to remove');
  for (const file of recorded) assert.ok(!fs.existsSync(path.join(photoDir, file)), 'the files are deleted');
  assert.strictEqual(findPhotoByToken(db, renewed, later).status, 'removed', 'with no photos left the link stops working, and says the pictures were deleted');
  assert.strictEqual(statusNow(), null, 'and the sign-up has no link status');
  setPhotoEmailStatus(db, id, renewed, 'sent');
  assert.strictEqual(statusNow(), null, 'a late send result cannot bring a removed link back');
  assert.ok(fs.existsSync(path.join(photoDir, b1)), 'another sign-up\'s photo is untouched');
  // New photos and a new first link: the old links keep saying what happened to them
  assert.strictEqual(addPhoto(db, id, await store()), 'ok');
  const fresh = renewPhotoLink(db, id, later, { onlyIfNoLink: true });
  assert.ok(fresh, 'a first link for the new photos');
  assert.strictEqual(findPhotoByToken(db, fresh, later).status, 'ok', 'the new link opens the new photo');
  assert.strictEqual(findPhotoByToken(db, renewed, later).status, 'removed', 'the link from before the photos were deleted still says so');
  assert.strictEqual(findPhotoByToken(db, token, later).status, 'replaced', 'and the oldest still says it was replaced');
  assert.strictEqual(removePhotos(db, id), 'removed');
  print('Test 6 OK');

  // Test 7: photos of archived sign-ups
  print('Test 7: removeArchivedPhotos');
  const c = addSignup(db, v.value, '10.0.0.3').id;
  const c1 = await store();
  const c2 = await store();
  assert.strictEqual(addPhoto(db, c, c1), 'ok');
  assert.strictEqual(addPhoto(db, c, c2), 'ok');
  const cToken = renewPhotoLink(db, c, now, { onlyIfNoLink: true });
  assert.ok(cToken, 'a sign-up with photos and no link gets its first link');
  assert.strictEqual(renewPhotoLink(db, c, now, { onlyIfNoLink: true }), null, 'but only once');
  setArchived(db, c, true);
  assert.strictEqual(findPhotoByToken(db, cToken, now).status, 'ok', 'archiving a sign-up does not end its link');
  assert.deepStrictEqual(removeArchivedPhotos(db, () => false), { deleted: 0, failed: 2 }, 'failed deletes are counted per photo');
  assert.strictEqual(findPhotoByToken(db, cToken, now).status, 'ok', 'and keep their records for a retry');
  assert.deepStrictEqual(removeArchivedPhotos(db), { deleted: 2, failed: 0 });
  assert.ok(!fs.existsSync(path.join(photoDir, c1)) && !fs.existsSync(path.join(photoDir, c2)), 'files deleted');
  assert.strictEqual(findPhotoByToken(db, cToken, now).status, 'removed', 'the link stops working: the pictures were deleted');
  assert.ok(fs.existsSync(path.join(photoDir, b1)), 'active sign-ups keep their photos');
  assert.ok(listSignups(db, { archived: true }).some((r) => r.id === c), 'the archived sign-up itself stays');
  print('Test 7 OK');

  // Test 7b: each way a link can fail has its own message for the visitor
  print('Test 7b: messages');
  const problems = ['expired', 'removed', 'replaced', 'invalid'] as const;
  assert.strictEqual(new Set(problems.map((p) => PHOTO_LINK_MESSAGES[p])).size, 4, 'four different messages');
  for (const problem of problems) assert.ok(PHOTO_LINK_MESSAGES[problem].length > 20, `${problem} has a message`);
  assert.ok(/deleted/i.test(PHOTO_LINK_MESSAGES.removed) && /newer/i.test(PHOTO_LINK_MESSAGES.replaced) && /expired/i.test(PHOTO_LINK_MESSAGES.expired), 'each says what happened');
  assert.strictEqual(findPhotoByToken(db, 'z'.repeat(43), now).status, 'invalid', 'a link we never made is the only one that is "not valid"');
  assert.ok(/did not arrive/i.test(PHOTO_LINK_MESSAGES.replaced), 'if the new email never came, the visitor is told to contact us');
  // An expired link that is then replaced says "replaced": that is the more useful thing to tell the visitor
  const d = addSignup(db, v.value, '10.0.0.4').id;
  assert.strictEqual(addPhoto(db, d, await store()), 'ok');
  const dToken = renewPhotoLink(db, d, now);
  assert.ok(dToken);
  const afterExpiry = new Date(now.getTime() + (PHOTO_LINK_DAYS + 1) * day);
  assert.strictEqual(findPhotoByToken(db, dToken, afterExpiry).status, 'expired');
  assert.ok(renewPhotoLink(db, d, afterExpiry));
  assert.strictEqual(findPhotoByToken(db, dToken, afterExpiry).status, 'replaced', 'once a newer link exists the old, expired one says so');
  const endedRows = db.prepare('SELECT COUNT(*) AS n FROM santa_photo_ended_links').get() as { n: number };
  assert.ok(endedRows.n >= 4, 'ended links are remembered');
  print('Test 7b OK');

  // Test 8: the link and the email
  print('Test 8: link and email');
  assert.strictEqual(photoDownloadUrl('https://show.example.com/', 'tok'), 'https://show.example.com/santa-photos/download?token=tok');
  const mail = createPhotoReadyEmail("Joe's <b>Lights</b>", 'IMG_0423', 'https://show.example.com/santa-photos/download?token=abc&x=1', PHOTO_LINK_DAYS);
  assert.ok(mail.text.includes('https://show.example.com/santa-photos/download?token=abc&x=1'), 'the plain-text link is as made');
  assert.ok(mail.html.includes('token=abc&amp;x=1'), 'the HTML link is escaped');
  assert.ok(!mail.html.includes('<b>Lights</b>'), 'site name escaped');
  assert.ok(mail.text.includes(String(PHOTO_LINK_DAYS)) && mail.text.includes('IMG_0423'));
  assert.ok(!/Smith|555/.test(mail.text), 'no name or phone goes into the message');
  assert.ok(mail.text.includes('Forward this email') && mail.html.includes('Forward this email'), 'says how family can get them');
  assert.ok(!createPhotoReadyEmail('Lights\r\nBcc: x@y.com', '7', 'https://x.test', 30).subject.includes('\n'), 'no line break in the subject');
  print('Test 8 OK');

  // Test 9: the per-IP limit on downloading
  print('Test 9: allowPhotoAttempt');
  const t0 = 1_000_000;
  for (let i = 0; i < 100; i += 1) assert.ok(allowPhotoAttempt('9.9.9.9', t0), `attempt ${i + 1} allowed`);
  assert.strictEqual(allowPhotoAttempt('9.9.9.9', t0 + 1000), false, 'the 101st is refused');
  assert.ok(allowPhotoAttempt('8.8.8.8', t0 + 1000), 'another visitor is not affected');
  assert.ok(allowPhotoAttempt('9.9.9.9', t0 + 11 * 60 * 1000), 'allowed again after the window');
  print('Test 9 OK');

  // Test 10: the archive is kept apart by year
  print('Test 10: archive years');
  // A sign-up belongs to the year it was made on the show's clock (here America/Chicago, UTC-6 in winter)
  assert.strictEqual(signupYear('2027-01-01 03:00:00', 'America/Chicago'), 2026, '9 pm on December 31 stays in that year');
  assert.strictEqual(signupYear('2026-01-01 05:59:59', 'America/Chicago'), 2025, 'the last second of the old year');
  assert.strictEqual(signupYear('2026-01-01 06:00:00', 'America/Chicago'), 2026, 'the first second of the new year');
  assert.deepStrictEqual(yearBounds(2026, 'America/Chicago'), { start: '2026-01-01 06:00:00', end: '2027-01-01 06:00:00' });
  assert.strictEqual(signupYear('not a date'), null, 'an unreadable date belongs to no year');
  // Neighbouring years meet exactly, even in a zone that skipped a midnight (no overlap, no gap)
  for (const zone of ['America/Chicago', 'Asia/Khandyga', 'Pacific/Apia']) {
    for (let y = 2003; y < 2031; y += 1) {
      assert.strictEqual(yearBounds(y, zone).end, yearBounds(y + 1, zone).start, `${zone} ${y} meets ${y + 1}`);
    }
  }
  // What counts as a year in a request: "all years" only when it is left out; anything odd is refused, never read as "all"
  assert.strictEqual(parseYear(undefined), undefined, 'left out = no year given');
  for (const good of [2026, '2026', 2000, '2100']) assert.strictEqual(parseYear(good), Number(good), `${String(good)} is a year`);
  for (const bad of [null, '', '2e3', [2026], 2026.5, '+2026', ' 2026', '026', 1999, 2101, '1999', NaN, Infinity, true, {}, '20260']) {
    assert.strictEqual(parseYear(bad), null, `${JSON.stringify(bad)} is refused`);
  }

  db.prepare('DELETE FROM santa_photo_files').run();
  db.prepare('DELETE FROM santa_photo_signups').run();
  const makeSignup = (createdAt: string, archived: boolean, label: string) => {
    const sid = addSignup(db, { ...v.value, firstName: label }, '10.0.1.1').id;
    db.prepare('UPDATE santa_photo_signups SET created_at = ?, archived_at = ? WHERE id = ?').run(createdAt, archived ? '2027-01-10 12:00:00' : null, sid);
    return sid;
  };
  const y25 = makeSignup('2025-12-05 20:00:00', true, 'Old');
  const y26a = makeSignup('2026-12-05 20:00:00', true, 'Newa');
  const y26b = makeSignup('2026-12-06 20:00:00', true, 'Newb');
  const act26 = makeSignup('2026-12-07 20:00:00', false, 'Active');
  const f25 = await store();
  const f26 = await store();
  assert.strictEqual(addPhoto(db, y25, f25), 'ok');
  assert.strictEqual(addPhoto(db, y26a, f26), 'ok');
  const t25 = renewPhotoLink(db, y25, now);
  const t26 = renewPhotoLink(db, y26a, now);
  assert.ok(t25 && t26);

  assert.deepStrictEqual(listArchiveYears(db), [2026, 2025], 'archived years, newest first (active sign-ups do not count)');
  assert.deepStrictEqual(listSignups(db, { archived: true, year: 2026 }).map((r) => r.id).sort(), [y26a, y26b].sort());
  assert.deepStrictEqual(listSignups(db, { archived: true, year: 2025 }).map((r) => r.id), [y25]);
  assert.strictEqual(listSignups(db, { archived: true }).length, 3, 'no year: everything archived');
  assert.deepStrictEqual(listSignups(db, { archived: true, year: 2030 }), [], 'a year with nobody in it');
  assert.deepStrictEqual(listSignups(db).map((r) => r.id), [act26], 'the active list is separate');

  // Photos of one year only
  assert.deepStrictEqual(removeArchivedPhotos(db, undefined, 2025), { deleted: 1, failed: 0 });
  assert.ok(!fs.existsSync(path.join(photoDir, f25)) && fs.existsSync(path.join(photoDir, f26)), 'only the 2025 photo is gone');
  assert.strictEqual(findPhotoByToken(db, t25, now).status, 'removed');
  assert.strictEqual(findPhotoByToken(db, t26, now).status, 'ok', 'the 2026 link still works');

  // Erase one archived year for good
  assert.deepStrictEqual(deleteArchivedYear(db, 2026, () => false), { deleted: 1, failed: 1 }, 'a sign-up whose photo could not be deleted is kept');
  const exists = (sid: number) => db.prepare('SELECT 1 FROM santa_photo_signups WHERE id = ?').get(sid) !== undefined;
  assert.ok(exists(y26a) && !exists(y26b), 'the one with nothing to fail on is erased, the other waits for a retry');
  assert.deepStrictEqual(deleteArchivedYear(db, 2026), { deleted: 1, failed: 0 });
  assert.ok(!exists(y26a) && !fs.existsSync(path.join(photoDir, f26)), 'sign-up and photo file are gone');
  assert.strictEqual(findPhotoByToken(db, t26, now).status, 'removed', 'its link says the pictures were deleted');
  assert.ok(exists(y25) && exists(act26), 'another year, and active sign-ups, are untouched');
  assert.deepStrictEqual(listArchiveYears(db), [2025]);
  assert.deepStrictEqual(deleteArchivedYear(db, 2024), { deleted: 0, failed: 0 }, 'nothing there is fine');
  // A sign-up restored from the archive is no longer archived, so erasing its year leaves it alone
  const y27 = makeSignup('2027-12-05 20:00:00', true, 'Back');
  assert.strictEqual(setArchived(db, y27, false), true);
  assert.deepStrictEqual(deleteArchivedYear(db, 2027), { deleted: 0, failed: 0 });
  assert.ok(exists(y27));
  print('Test 10 OK');

  if (saved === undefined) delete process.env.SANTA_PHOTOS_DIR; else process.env.SANTA_PHOTOS_DIR = saved;
  print('Test 11: opened and downloaded');
  {
    const id = Number(db.prepare(`INSERT INTO santa_photo_signups (first_name, last_name, email, phone, picture_number) VALUES ('Pick', 'Up', 'p@x.com', '5551234567', '900')`).run().lastInsertRowid);
    const photoIds = ['p1.jpg', 'p2.jpg'].map((file) => Number(db.prepare('INSERT INTO santa_photo_files (signup_id, file) VALUES (?, ?)').run(id, file).lastInsertRowid));
    const row = () => {
      const found = listSignups(db).find((r) => r.id === id);
      assert.ok(found);
      return found;
    };
    const token = renewPhotoLink(db, id) as string;
    assert.deepStrictEqual([row().photo_opened_at, row().downloaded_count, row().last_downloaded_at], [null, 0, null]);
    markPhotoPageOpened(db, token, new Date('2026-12-07T22:00:00Z'));
    markPhotoPageOpened(db, token, new Date('2026-12-08T22:00:00Z'));
    assert.strictEqual(row().photo_opened_at, '2026-12-07 22:00:00', 'the first open is kept');
    markPhotoDownloaded(db, photoIds[0], new Date('2026-12-07T22:01:00Z'));
    markPhotoDownloaded(db, photoIds[0], new Date('2026-12-07T22:05:00Z'));
    assert.deepStrictEqual([row().downloaded_count, row().last_downloaded_at], [1, '2026-12-07 22:05:00'], 'one photo twice is one photo');
    const next = renewPhotoLink(db, id) as string;
    assert.deepStrictEqual([row().photo_opened_at, row().downloaded_count], [null, 1], 'a new link is unopened; downloads stay');
    markPhotoPageOpened(db, token);
    assert.strictEqual(row().photo_opened_at, null, 'the replaced link no longer counts');
    markPhotoPageOpened(db, next);
    markPhotoPageOpened(db, 'not a token');
    assert.ok(row().photo_opened_at);
    removePhotos(db, id, () => true);
    assert.deepStrictEqual([row().photo_opened_at, row().downloaded_count], [null, 0], 'removing the photos clears both');
  }
  print('Test 11 OK');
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
