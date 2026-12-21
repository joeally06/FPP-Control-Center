import assert from 'assert';
import Database from 'better-sqlite3';
import {
  getNormalVolume,
  normalizeSongVolume,
  saveSongVolume,
  setFppVolume,
  setNormalVolume,
  setSongVolume,
  songKey,
  songVolumeStep,
  songVolumeTarget,
  volumeToApply,
} from '../lib/song-volume';

function print(msg: string) {
  console.log('[test-song-volume] ' + msg);
}

// The tables as migrations 004 and 019 create them (only the columns read here); migration 037 adds the volume column
function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE settings (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, value TEXT NOT NULL, description TEXT, category TEXT DEFAULT 'general', updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE jukebox_song_details (sequence_name TEXT PRIMARY KEY, duration_seconds REAL, category TEXT, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);
  `);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../migrations/037_song_volume.js')(db);
  return db;
}

// Test 1: what counts as a volume
(() => {
  print('Test 1: normalizeSongVolume');
  assert.strictEqual(normalizeSongVolume(0), 0);
  assert.strictEqual(normalizeSongVolume(100), 100);
  assert.strictEqual(normalizeSongVolume('55'), 55);
  assert.strictEqual(normalizeSongVolume(' 7 '), 7);
  for (const empty of ['', '  ', null, undefined]) assert.strictEqual(normalizeSongVolume(empty), null, `${String(empty)} → use the normal volume`);
  for (const bad of [-1, 101, 50.5, 'abc', '1e2', '-5', '1000', NaN, Infinity, {}, [], true]) {
    assert.throws(() => normalizeSongVolume(bad), `${JSON.stringify(bad)} must be rejected`);
  }
  assert.strictEqual(songKey('Wizards.fseq'), 'Wizards');
  assert.strictEqual(songKey('Wizards'), 'Wizards');
  assert.strictEqual(songKey('Wizards.FSEQ'), 'Wizards');
  print('Test 1 OK');
})();

// Test 2: migration 037 and the stored levels
(() => {
  print('Test 2: storage');
  const db = makeDb();
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../migrations/037_song_volume.js')(db); // idempotent
  const columns = db.prepare('PRAGMA table_info(jukebox_song_details)').all().map((c) => (c as { name: string }).name);
  assert.ok(columns.includes('volume'), 'volume column exists');

  assert.strictEqual(songVolumeTarget(db, 'Wizards.fseq'), null, 'no own level, no normal level → change nothing');
  setNormalVolume(db, 80);
  assert.strictEqual(getNormalVolume(db), 80);
  assert.strictEqual(songVolumeTarget(db, 'Wizards.fseq'), 80, 'no own level → the normal level');

  db.prepare("INSERT INTO jukebox_song_details (sequence_name, category) VALUES ('Wizards', 'Rock')").run();
  setSongVolume(db, 'Wizards.fseq', 65);
  assert.strictEqual(songVolumeTarget(db, 'Wizards.fseq'), 65, 'own level wins; .fseq or not');
  assert.strictEqual(songVolumeTarget(db, 'Wizards'), 65);
  assert.strictEqual(songVolumeTarget(db, 'Other.fseq'), 80, 'other songs stay at the normal level');
  assert.strictEqual((db.prepare("SELECT category FROM jukebox_song_details WHERE sequence_name = 'Wizards'").get() as { category: string }).category, 'Rock', 'saving a volume keeps the category');

  setSongVolume(db, 'Wizards', 0);
  assert.strictEqual(songVolumeTarget(db, 'Wizards'), 0, '0 is a real level, not "unset"');
  setSongVolume(db, 'Wizards', null);
  assert.strictEqual(songVolumeTarget(db, 'Wizards'), 80, 'cleared → normal level again');

  setSongVolume(db, 'Brand New.fseq', 40);
  assert.strictEqual(songVolumeTarget(db, 'Brand New'), 40, 'a song with no details row yet gets one');

  db.prepare("UPDATE settings SET value = 'loud' WHERE key = 'song_volume_normal'").run();
  assert.strictEqual(getNormalVolume(db), null, 'a damaged normal setting is ignored, not applied');
  db.close();
  print('Test 2 OK');
})();

// Test 3: when the poller changes FPP's volume
(() => {
  print('Test 3: volumeToApply');
  const playing = (sequence: string, volume = 70) => ({ status_name: 'playing', current_sequence: sequence, volume });
  assert.strictEqual(volumeToApply(null, playing('A.fseq'), 55), 55, 'a new song gets its level');
  assert.strictEqual(volumeToApply('A.fseq', playing('B.fseq'), 55), 55, 'the next song gets its level');
  assert.strictEqual(volumeToApply('A.fseq', playing('A.fseq'), 55), null, 'the same song again: leave a hand-set volume alone');
  assert.strictEqual(volumeToApply(null, playing('A.fseq', 55), 55), null, 'FPP is already at that level');
  assert.strictEqual(volumeToApply(null, playing('A.fseq'), 0), 0, 'level 0 is applied');
  assert.strictEqual(volumeToApply(null, playing('A.fseq', 0), 70), 70, 'FPP at 0 is moved up');
  assert.strictEqual(volumeToApply(null, playing('A.fseq'), null), null, 'no level → change nothing');
  assert.strictEqual(volumeToApply(null, { status_name: 'idle', current_sequence: 'A.fseq', volume: 70 }, 55), null, 'idle');
  assert.strictEqual(volumeToApply(null, { status_name: 'playing', current_sequence: null, volume: 70 }, 55), null, 'no song name');
  assert.strictEqual(volumeToApply(null, { status_name: 'playing', current_sequence: 'A.fseq' }, 55), 55, 'FPP did not report a volume');
  print('Test 3 OK');
})();

// Test 3b: the poller's per-poll logic with a fake sender
async function testStep() {
  print('Test 3b: songVolumeStep');
  const sent: number[] = [];
  const works = async (v: number) => { sent.push(v); return true; };
  const fails = async (v: number) => { sent.push(v); return false; };
  const playing = (sequence: string, volume = 70) => ({ status_name: 'playing', current_sequence: sequence, volume });
  {
    assert.strictEqual(await songVolumeStep(null, playing('A.fseq'), 55, works), 'A.fseq');
    assert.deepStrictEqual(sent, [55], 'a new song is sent its level');
    assert.strictEqual(await songVolumeStep('A.fseq', playing('A.fseq'), 55, works), 'A.fseq');
    assert.deepStrictEqual(sent, [55], 'the same song on the next poll is left alone (a hand-set volume survives)');

    sent.length = 0;
    assert.strictEqual(await songVolumeStep('A.fseq', playing('B.fseq'), 40, fails), 'A.fseq', 'a failed command keeps the old song so the next poll retries');
    assert.strictEqual(await songVolumeStep('A.fseq', playing('B.fseq'), 40, works), 'B.fseq');
    assert.deepStrictEqual(sent, [40, 40], 'retried on the next poll');

    sent.length = 0;
    assert.strictEqual(await songVolumeStep('B.fseq', { status_name: 'idle', current_sequence: null }, 40, works), null, 'idle forgets the song');
    assert.strictEqual(await songVolumeStep(null, playing('B.fseq'), 40, works), 'B.fseq');
    assert.deepStrictEqual(sent, [40], 'the same song starting again after idle gets its level again');

    sent.length = 0;
    assert.strictEqual(await songVolumeStep('A.fseq', playing('C.fseq', 70), null, works), 'C.fseq', 'no level at all: nothing sent, song remembered');
    assert.strictEqual(await songVolumeStep('A.fseq', playing('C.fseq', 40), 40, works), 'C.fseq', 'FPP already there: nothing sent');
    assert.deepStrictEqual(sent, []);
  }
  print('Test 3b OK');
}

// Test 3c: saving a volume from the admin API (what the route calls), with a fake sender
async function testSave() {
  print('Test 3c: saveSongVolume');
  const fresh = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const state = (sequence: string | null, volume = 70, status = 'playing') => ({ status, current_sequence: sequence, volume, last_updated: fresh });
  const sent: number[] = [];
  const send = async (v: number) => { sent.push(v); return true; };

  // Nothing playing and no normal level: refused, nothing saved
  let db = makeDb();
  let result = await saveSongVolume(db, 'A.fseq', 50, state(null, 70, 'idle'), send);
  assert.strictEqual(result.ok, false, 'needs a normal level first');
  assert.strictEqual(songVolumeTarget(db, 'A'), null, 'nothing was saved');
  result = await saveSongVolume(db, 'A.fseq', 50, undefined, send);
  assert.strictEqual(result.ok, false, 'no player state at all');
  result = await saveSongVolume(db, 'A.fseq', 50, state('B.fseq', 0), send);
  assert.strictEqual(result.ok, false, 'a reported volume of 0 is not trusted as the normal level');
  assert.strictEqual(getNormalVolume(db), null);
  // Clearing a level needs no normal level
  assert.strictEqual((await saveSongVolume(db, 'A.fseq', null, undefined, send)).ok, true);
  db.close();

  // First save while another song plays: FPP's current volume becomes the normal level, FPP is not touched
  db = makeDb();
  result = await saveSongVolume(db, 'A.fseq', 50, state('B.fseq', 72), send);
  assert.deepStrictEqual(result, { ok: true, appliedNow: false, normalVolume: 72 });
  assert.strictEqual(songVolumeTarget(db, 'A'), 50);
  assert.strictEqual(songVolumeTarget(db, 'B'), 72);
  assert.deepStrictEqual(sent, [], 'another song is playing: FPP is left alone');

  // The song that is playing changes FPP right away (with or without .fseq)
  result = await saveSongVolume(db, 'A', 45, state('A.fseq', 72), send);
  assert.deepStrictEqual(result, { ok: true, appliedNow: true, normalVolume: 72 });
  assert.deepStrictEqual(sent, [45]);

  // Clearing the playing song's level returns FPP to the normal level at once
  result = await saveSongVolume(db, 'A.fseq', null, state('A.fseq', 45), send);
  assert.deepStrictEqual(result, { ok: true, appliedNow: true, normalVolume: 72 });
  assert.deepStrictEqual(sent, [45, 72]);

  // A stale "playing" row is not trusted
  const stale = { status: 'playing', current_sequence: 'A.fseq', volume: 72, last_updated: '2020-01-01 00:00:00' };
  result = await saveSongVolume(db, 'A.fseq', 30, stale, send);
  assert.deepStrictEqual(result, { ok: true, appliedNow: false, normalVolume: 72 });
  assert.deepStrictEqual(sent, [45, 72], 'nothing sent for a stale row');
  db.close();
  print('Test 3c OK');
}

// Test 4: the command sent to FPP (a fake fetch; nothing reaches a real player)
async function testCommand() {
  print('Test 4: setFppVolume');
  process.env.FPP_URL = 'http://fpp.test';
  const calls: { url: string; init: RequestInit }[] = [];
  const ok = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;
  assert.strictEqual(await setFppVolume(42, ok), true);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].url, 'http://fpp.test/api/command');
  assert.strictEqual(calls[0].init.method, 'POST');
  assert.deepStrictEqual(JSON.parse(String(calls[0].init.body)), { command: 'Volume Set', args: ['42'] });

  const refused = (async () => new Response('no', { status: 500 })) as unknown as typeof fetch;
  const failing = (async () => { throw new Error('down'); }) as unknown as typeof fetch;
  const logged = console.error;
  console.error = () => {};
  try {
    assert.strictEqual(await setFppVolume(42, refused), false, 'FPP error → false');
    assert.strictEqual(await setFppVolume(42, failing), false, 'unreachable → false, not a throw');
  } finally {
    console.error = logged;
  }
  print('Test 4 OK');
}

(async () => {
  await testStep();
  await testSave();
  await testCommand();
  print('All tests passed.');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
