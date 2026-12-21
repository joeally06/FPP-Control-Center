// Per-song volume. FPP has one volume control, so the poller sets it each time a new song starts
// (and the admin API sets it right away for the song that is playing). Every function takes the
// database as a parameter so the standalone poller can use this without importing lib/database.ts.

import type Database from 'better-sqlite3';
import { fetchFpp } from './fpp-config';
import { isFreshPlaying, type FppStateRow } from './fpp-state';

export const NORMAL_VOLUME_KEY = 'song_volume_normal';
export const MAX_SONG_NAME_LENGTH = 255;

/** A whole number from 0 to 100 as a number, '' / null / undefined as null ("use the normal volume"). Anything else throws. */
export function normalizeSongVolume(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const text = typeof value === 'string' ? value.trim() : value;
  if (text === '') return null;
  const volume = typeof text === 'number' ? text : /^\d{1,3}$/.test(text as string) ? Number(text) : NaN;
  if (!Number.isInteger(volume) || volume < 0 || volume > 100) throw new Error('Volume must be a whole number from 0 to 100');
  return volume;
}

/** The song name FPP reports ("Song.fseq") as the key used in the database ("Song") */
export function songKey(sequence: string): string {
  return sequence.replace(/\.fseq$/i, '');
}

/** The normal volume setting, or null when it hasn't been set or isn't a valid level */
export function getNormalVolume(db: Database.Database): number | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(NORMAL_VOLUME_KEY) as { value: string } | undefined;
  if (!row) return null;
  try {
    return normalizeSongVolume(row.value);
  } catch {
    return null;
  }
}

export function setNormalVolume(db: Database.Database, volume: number): void {
  db.prepare(`
    INSERT INTO settings (key, value, description, category, updated_at)
    VALUES (?, ?, 'Volume for songs without their own level', 'jukebox', CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
  `).run(NORMAL_VOLUME_KEY, String(volume));
}

/** The song's own volume, or null when it has none */
export function getSongVolume(db: Database.Database, sequence: string): number | null {
  const row = db.prepare('SELECT volume FROM jukebox_song_details WHERE sequence_name = ?').get(songKey(sequence)) as { volume: number | null } | undefined;
  return row?.volume ?? null;
}

/** Saves one song's volume; null clears it. Keeps the song's other details. */
export function setSongVolume(db: Database.Database, sequence: string, volume: number | null): void {
  db.prepare(`
    INSERT INTO jukebox_song_details (sequence_name, volume, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(sequence_name) DO UPDATE SET volume = excluded.volume, updated_at = CURRENT_TIMESTAMP
  `).run(songKey(sequence), volume);
}

/** The volume FPP should play this song at: its own, else the normal volume, else null (change nothing) */
export function songVolumeTarget(db: Database.Database, sequence: string): number | null {
  return getSongVolume(db, sequence) ?? getNormalVolume(db);
}

/**
 * The volume to send to FPP now, or null to leave it alone. Only a song that just started gets a
 * change, so a volume the operator sets by hand lasts until the next song.
 */
export function volumeToApply(
  previousSequence: string | null,
  status: { status_name?: string; current_sequence?: string | null; volume?: number },
  target: number | null,
): number | null {
  if (status.status_name !== 'playing' || !status.current_sequence) return null;
  if (status.current_sequence === previousSequence) return null;
  if (target === null || status.volume === target) return null;
  return target;
}

/**
 * One poll of the volume logic. Returns the song to remember as handled: the playing one once its volume
 * is set (or needs no change), the old one when the command failed (so the next poll tries again), and
 * null when nothing is playing (so the next song to start gets its level, even the same song again).
 * A failed poll never reaches this, so a volume set by hand survives a missed poll.
 */
export async function songVolumeStep(
  previousSequence: string | null,
  status: { status_name?: string; current_sequence?: string | null; volume?: number },
  target: number | null,
  send: (volume: number) => Promise<boolean>,
): Promise<string | null> {
  const sequence = status.status_name === 'playing' && status.current_sequence ? status.current_sequence : null;
  if (!sequence) return null;
  const volume = volumeToApply(previousSequence, status, target);
  if (volume === null) return sequence;
  return (await send(volume)) ? sequence : previousSequence;
}

/** What the admin API knows about FPP: the cached player state row (undefined when there is none) */
export type VolumePlayerState = Pick<FppStateRow, 'status' | 'current_sequence' | 'volume' | 'last_updated'>;

export type SaveSongVolumeResult =
  | { ok: true; appliedNow: boolean; normalVolume: number | null }
  | { ok: false; error: string };

/**
 * Saves one song's volume (null = use the normal volume). Other songs return to the normal volume, so it
 * must exist before any song gets its own: until it is set, FPP's current volume is taken, but only while a
 * song is playing (the cached volume is meaningless otherwise). When that song is the one playing, FPP
 * changes right away so the admin can hear it.
 */
export async function saveSongVolume(
  db: Database.Database,
  sequence: string,
  volume: number | null,
  state: VolumePlayerState | undefined,
  send: (volume: number) => Promise<boolean> = setFppVolume,
): Promise<SaveSongVolumeResult> {
  const playing = isFreshPlaying(state);

  if (volume !== null && getNormalVolume(db) === null) {
    // 0 is also what the poller stores when FPP leaves the volume out, so it can't be trusted as "normal"
    if (!playing || typeof state?.volume !== 'number' || state.volume <= 0) {
      return { ok: false, error: 'Set the normal volume first (Jukebox → Request rules), or start the show so it can be read from FPP.' };
    }
    setNormalVolume(db, state.volume);
  }

  setSongVolume(db, sequence, volume);

  let appliedNow = false;
  if (playing && songKey(state.current_sequence) === songKey(sequence)) {
    const target = songVolumeTarget(db, sequence);
    if (target !== null) appliedNow = await send(target);
  }
  return { ok: true, appliedNow, normalVolume: getNormalVolume(db) };
}

/** Sets FPP's volume. Returns false when FPP refuses or can't be reached; never throws. */
export async function setFppVolume(volume: number, fetcher: typeof fetch = fetch): Promise<boolean> {
  try {
    const response = await fetchFpp('/api/command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'Volume Set', args: [String(volume)] }),
      signal: AbortSignal.timeout(5000),
    }, fetcher);
    if (!response.ok) console.error(`[Song volume] FPP refused Volume Set ${volume}: HTTP ${response.status}`);
    return response.ok;
  } catch (error) {
    console.error('[Song volume] Could not set FPP volume:', error instanceof Error ? error.message : String(error));
    return false;
  }
}
