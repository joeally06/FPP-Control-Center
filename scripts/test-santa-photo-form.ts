/*
 The public Pictures with Santa form: second email, duplicate numbers, and the defences (injection, size, bots, receipts)
 Usage: node -r esbuild-register scripts/test-santa-photo-form.ts
 */
import assert from 'assert';
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';
import { migrateDatabase } from './database-migrations';
import { matchesSignup } from '../lib/santa-photo-search';

function print(msg: string) {
  console.log('[test-santa-photo-form] ' + msg);
}

const good = { firstName: 'Ann', lastName: 'Lee', email: 'a@example.com', phone: '5551234567', pictureNumber: '12' };

const tmp = path.resolve('tmp');
fs.mkdirSync(tmp, { recursive: true });
const dir = fs.mkdtempSync(path.join(tmp, 'test-santa-form-'));
process.env.VOTES_DB_PATH = path.join(dir, 'test.db');
const seed = new Database(process.env.VOTES_DB_PATH);
migrateDatabase(seed);
seed.close();

async function main() {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const lib = require('../lib/santa-photos.ts') as typeof import('../lib/santa-photos');
  const db = (require('../lib/database.ts') as typeof import('../lib/database')).default;
  const route = require('../app/api/santa-photos/route.ts') as typeof import('../app/api/santa-photos/route');
  /* eslint-enable @typescript-eslint/no-require-imports */

  const add = (change: object = {}, ip = '10.0.0.1') => {
    const result = lib.validateSignup({ ...good, ...change });
    assert.ok(result.ok, JSON.stringify(change));
    if (!result.ok) throw new Error('unreachable');
    return lib.addSignup(db, result.value, ip);
  };

  print('Test 1: second email');
  const none = lib.validateSignup(good);
  assert.ok(none.ok && none.value.secondEmail === '');
  const two = lib.validateSignup({ ...good, secondEmail: ' Gran@Example.com ' });
  assert.ok(two.ok && two.value.secondEmail === 'gran@example.com');
  for (const bad of ['gr%an@example.com', 'a'.repeat(64) + '@' + ('b'.repeat(60) + '.').repeat(3) + 'com', 'nope', 'a@b.com\r\nBcc: x@y.com', '<a@b.com>', 5]) {
    assert.strictEqual(lib.validateSignup({ ...good, secondEmail: bad }).ok, false, String(bad));
  }
  // 200 characters as typed, longer once lower-cased (a dotted capital I becomes two characters)
  const grows = 'İ' + 'a'.repeat(63) + '@' + ('b'.repeat(33) + '.').repeat(3) + 'b'.repeat(29) + '.com';
  const grown = lib.validateSignup({ ...good, email: grows });
  assert.ok(!grown.ok || grown.value.email.length <= 200, 'never stored longer than the mailer keeps');
  const missing =lib.validateSignup({ ...good, email: undefined });
  assert.ok(!missing.ok && missing.errors.length === 1, 'one message for a missing email');

  print('Test 2: injection text is refused or stored as plain text');
  for (const attack of ["x'; DROP TABLE santa_photo_signups; --", "' OR '1'='1", '1 UNION SELECT * FROM settings']) {
    const result = lib.validateSignup({ ...good, pictureNumber: attack, firstName: attack });
    assert.strictEqual(result.ok, false, attack);
  }
  const quoted = add({ lastName: "O'Neil" });
  assert.strictEqual(lib.listSignups(db).find((r) => r.id === quoted.id)?.last_name, "O'Neil");

  print('Test 3: duplicate picture numbers are counted');
  db.prepare('DELETE FROM santa_photo_signups').run();
  add({ pictureNumber: '12', secondEmail: 'gran@example.com' });
  add({ pictureNumber: '#12' });
  add({ pictureNumber: '13' });
  add({ pictureNumber: 'A#12' });
  add({ pictureNumber: 'A12' });
  assert.deepStrictEqual(lib.listSignups(db).map((r) => r.same_number_count).sort(), [1, 1, 1, 2, 2]);
  assert.ok(lib.signupsToCsv(lib.listSignups(db)).includes('"gran@example.com"'));

  const row = { first_name: 'Ann', last_name: "O'Neil", email: 'ann@example.com', second_email: 'gran@example.com', phone: '(555) 123-4567', picture_number: '42' };
  for (const hit of ['', '  ', '42', 'ann', "o'neil", 'ANN O', 'gran@', '5551234567', '555-123', 'neil 42']) {
    assert.strictEqual(matchesSignup(row, hit), true, `should find: ${hit}`);
  }
  for (const miss of ['43', 'bob', 'ann bob', '999999']) assert.strictEqual(matchesSignup(row, miss), false, `should not find: ${miss}`);

  print('Test 4: receipts to one address are limited');
  db.prepare('DELETE FROM santa_photo_signups').run();
  const sends = [1, 2, 3, 4, 5].map(() => add().sendEmail);
  assert.deepStrictEqual(sends, [true, true, true, false, false]);
  assert.strictEqual(add({ email: 'other@example.com' }).sendEmail, true);
  assert.strictEqual(lib.listSignups(db).length, 6, 'every sign-up is still saved');

  // Both answers below return before anything is saved or an email is queued
  const post = (body: string) => route.POST(new NextRequest('http://test.local/api/santa-photos', { method: 'POST', body }));

  print('Test 5: oversized requests and bots');
  assert.strictEqual((await post(JSON.stringify({ ...good, firstName: 'a'.repeat(20000) }))).status, 413);
  assert.strictEqual((await post('{not json')).status, 400);
  const bot = await post(JSON.stringify({ ...good, leaveBlank: 'http://spam.example' }));
  assert.deepStrictEqual([bot.status, await bot.json()], [200, { success: true }]);
  print('All tests passed');
  db.close();
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    // Windows keeps the database files until the process lets go of them; tmp/ is disposable either way
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* left behind */ }
  });
