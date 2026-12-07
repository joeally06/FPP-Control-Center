// Pictures with Santa sign-ups: validation, storage and CSV export.
// Functions take the database so tests can use a throwaway one (same pattern as lib/trivia-game.ts).

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type Database from 'better-sqlite3';
import { DateTime } from 'luxon';
import sharp from 'sharp';
import validator from 'validator';
import DOMPurify from 'isomorphic-dompurify';
import { utcSqlToLocal } from './analytics-time';
import { APP_TIMEZONE, parseDbTimestamp } from './time-utils';
import { hashToken, isConfirmTokenShape, toDbTimestamp } from './santa-confirmation';

type Db = Database.Database;

export interface SignupInput {
  firstName?: unknown;
  lastName?: unknown;
  email?: unknown;
  phone?: unknown;
  pictureNumber?: unknown;
  secondEmail?: unknown;
}

export interface SignupValue {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  pictureNumber: string;
  /** '' when none was given */
  secondEmail: string;
}

export interface SignupRow {
  id: number;
  first_name: string;
  last_name: string;
  email: string;
  phone: string;
  picture_number: string;
  created_at: string;
  email_status: EmailStatus | null;
  archived_at: string | null;
  /** How many photos are stored for this sign-up. File names and the link token never leave the server. */
  photo_count: number;
  second_email?: string | null;
  /** Rows in this list with the same picture number in the same year, itself included */
  same_number_count?: number;
  photo_expires_at: string | null;
  photo_email_status: PhotoEmailStatus | null;
  /** Why the receipt or the link did not arrive, in plain words */
  email_error?: string | null;
  photo_email_error?: string | null;
  /** When the current link's page was first opened, and how many of the photos were downloaded */
  photo_opened_at?: string | null;
  downloaded_count?: number;
  last_downloaded_at?: string | null;
}

/** pending = being sent; null = no link sent yet */
/** 'sent' = accepted by the mail service; 'delivered' and 'bounced' come later from Resend's webhook */
export type PhotoEmailStatus = 'pending' | 'sent' | 'failed' | 'delivered' | 'bounced';

/** pending = being sent, skipped = the daily email limit was reached; null = saved before receipts existed */
export type EmailStatus = 'pending' | 'sent' | 'failed' | 'skipped' | 'delivered' | 'bounced';

/** Sign-ups accepted per IP address per hour (room for many guests on one shared Wi-Fi or phone network, stops a script) */
export const SIGNUPS_PER_IP_PER_HOUR = 100;

/** Receipt emails sent per day for all visitors together (UTC day). Past it, sign-ups are still saved but get no email. */
export const RECEIPT_EMAILS_PER_DAY = 200;

/** And to any one address, so the form cannot be used to fill someone's inbox */
export const RECEIPT_EMAILS_PER_ADDRESS_PER_DAY = 3;

const NAME_PATTERN = /^[\p{L}][\p{L}\p{M} '.-]*$/u;
const PHONE_PATTERN = /^[0-9 ()+.-]+$/;
const PICTURE_PATTERN = /^[A-Za-z0-9 _#-]+$/;

function clean(value: unknown): string {
  if (typeof value !== 'string') return '';
  return DOMPurify.sanitize(value.normalize('NFKC').trim(), { ALLOWED_TAGS: [], ALLOWED_ATTR: [] }).trim();
}

function validateName(raw: unknown, label: string, errors: string[]): string {
  // Phones with smart punctuation type O’Neil with a curly apostrophe; store the plain one
  const name = clean(raw).replace(/[‘’ʼ]/g, "'");
  if (!name) errors.push(`${label} is required`);
  else if (name.length > 50) errors.push(`${label} must be 50 characters or fewer`);
  else if (!NAME_PATTERN.test(name)) errors.push(`${label} contains invalid characters`);
  return name;
}

/**
 * The address as it will be stored, or '' with the reason added to errors. % and anything over 200 characters are
 * refused because the mailer strips them: mail would go to a different address than the one stored and counted.
 */
function validateEmail(input: unknown, label: string, errors: string[]): string {
  let email = '';
  const rawEmail = typeof input === 'string' ? input.trim() : '';
  if (!rawEmail) {
    if (typeof input === 'string') errors.push('Email address is required');
  } else if (rawEmail.length > 200 || /[\r\n<>{}%[\]\\]/.test(rawEmail) || !validator.isEmail(rawEmail)) {
    errors.push(`Please enter a valid ${label}`);
  } else {
    email = validator.normalizeEmail(rawEmail, {
      all_lowercase: true,
      // This is the address the photo is sent to: keep it exactly as typed (jo+santa@gmail.com stays that way)
      gmail_remove_dots: false,
      gmail_remove_subaddress: false,
      outlookdotcom_remove_subaddress: false,
      yahoo_remove_subaddress: false,
      icloud_remove_subaddress: false,
    }) || rawEmail.toLowerCase();
  }
  // Lower-casing can lengthen some characters: the limit has to hold for the value that is stored and sent
  if (email.length > 200) {
    errors.push(`Please enter a valid ${label}`);
    return '';
  }
  return email;
}

export function validateSignup(input: SignupInput): { ok: true; value: SignupValue } | { ok: false; errors: string[] } {
  const errors: string[] = [];

  const firstName = validateName(input.firstName, 'First name', errors);
  const lastName = validateName(input.lastName, 'Last name', errors);

  const email = validateEmail(input.email, 'email address', errors);
  if (!email && typeof input.email !== 'string') errors.push('Email address is required');
  // Optional: only checked when something was typed
  const second = typeof input.secondEmail === 'string' ? input.secondEmail.trim() : input.secondEmail ?? '';
  const secondEmail = second === '' ? '' : validateEmail(second, 'second email address', errors);
  if (typeof second !== 'string') errors.push('Please enter a valid second email address');

  const phone = clean(input.phone);
  const phoneDigits = phone.replace(/\D/g, '').length;
  if (!phone) errors.push('Phone number is required');
  else if (!PHONE_PATTERN.test(phone) || phone.length > 25 || phoneDigits < 7 || phoneDigits > 15) {
    errors.push('Please enter a valid phone number');
  }

  const pictureNumber = clean(input.pictureNumber);
  if (!pictureNumber) errors.push('Picture number is required');
  else if (pictureNumber.length > 20 || !PICTURE_PATTERN.test(pictureNumber)) {
    errors.push('Picture number can use letters, numbers, spaces, - _ and # (20 characters at most)');
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { firstName, lastName, email, phone, pictureNumber, secondEmail } };
}

export function countRecentSignups(db: Db, ip: string): number {
  return (db.prepare(
    `SELECT COUNT(*) AS c FROM santa_photo_signups WHERE ip_address = ? AND created_at >= datetime('now', '-1 hour')`
  ).get(ip) as { c: number }).c;
}

/**
 * Saves a sign-up. `sendEmail` says whether the caller should now send the receipt: the daily limit is
 * checked in the same synchronous step as the insert, so requests sent in parallel cannot all pass it.
 */
export function addSignup(db: Db, value: SignupValue, ip: string, now: Date = new Date()): { id: number; sendEmail: boolean } {
  const emailsToday = (db.prepare(
    `SELECT COUNT(*) AS c FROM santa_photo_signups WHERE email_status IN ('pending', 'sent', 'failed', 'delivered', 'bounced') AND created_at >= ?`
  ).get(now.toISOString().slice(0, 10)) as { c: number }).c;
  const toThisAddress = (db.prepare(
    `SELECT COUNT(*) AS c FROM santa_photo_signups WHERE email = ? AND email_status IN ('pending', 'sent', 'failed', 'delivered', 'bounced') AND created_at >= ?`
  ).get(value.email, now.toISOString().slice(0, 10)) as { c: number }).c;
  const sendEmail = emailsToday < RECEIPT_EMAILS_PER_DAY && toThisAddress < RECEIPT_EMAILS_PER_ADDRESS_PER_DAY;

  const result = db.prepare(`
    INSERT INTO santa_photo_signups (first_name, last_name, email, phone, picture_number, ip_address, email_status, second_email)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(value.firstName, value.lastName, value.email, value.phone, value.pictureNumber, ip, sendEmail ? 'pending' : 'skipped', value.secondEmail || null);
  return { id: Number(result.lastInsertRowid), sendEmail };
}

export function setEmailStatus(db: Db, id: number, status: EmailStatus, messageId: string | null = null): void {
  db.prepare('UPDATE santa_photo_signups SET email_status = ?, email_message_id = ?, email_error = NULL WHERE id = ?').run(status, messageId, id);
}

/**
 * The start of a year and the start of the next one on the show's clock, as stored (UTC) timestamps. A sign-up
 * at 9 pm on December 31 is still in that year even though it is already January in UTC.
 */
export function yearBounds(year: number, zone: string = APP_TIMEZONE): { start: string; end: string } {
  // Each January 1 is built on its own, so neighbouring years always meet exactly (no overlap, no gap)
  const startOf = (y: number) => toDbTimestamp(DateTime.fromObject({ year: y, month: 1, day: 1 }, { zone }).toUTC().toJSDate());
  return { start: startOf(year), end: startOf(year + 1) };
}

/**
 * A year from a request: undefined when it was left out (the caller may then mean "all years"), null when it was
 * given but is not a plain year from 2000 to 2100 (null, "", "2e3", [2026], 2026.5 ...). Never guess: erasing
 * and deleting depend on this.
 */
export function parseYear(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  const year = typeof value === 'number' ? value : typeof value === 'string' && /^\d{4}$/.test(value) ? Number(value) : NaN;
  return Number.isInteger(year) && year >= 2000 && year <= 2100 ? year : null;
}

/** The year a sign-up belongs to: the year it was made, on the show's clock */
export function signupYear(createdAt: string, zone: string = APP_TIMEZONE): number | null {
  return parseDbTimestamp(createdAt)?.setZone(zone).year ?? null;
}

/** In picture-number order (plain numbers by value, then other labels A-Z; the same number oldest first); the active list by default, or the archived one; optionally only one year (see yearBounds) */
export function listSignups(db: Db, opts: { archived?: boolean; year?: number } = {}): SignupRow[] {
  const bounds = opts.year === undefined ? null : yearBounds(opts.year);
  const rows = db.prepare(`
    SELECT id, first_name, last_name, email, second_email, phone, picture_number, created_at, email_status, archived_at,
           (SELECT COUNT(*) FROM santa_photo_files f WHERE f.signup_id = santa_photo_signups.id) AS photo_count,
           photo_expires_at, photo_email_status, email_error, photo_email_error, photo_opened_at,
           (SELECT COUNT(f.downloaded_at) FROM santa_photo_files f WHERE f.signup_id = santa_photo_signups.id) AS downloaded_count,
           (SELECT MAX(f.downloaded_at) FROM santa_photo_files f WHERE f.signup_id = santa_photo_signups.id) AS last_downloaded_at
    FROM santa_photo_signups
    WHERE archived_at IS ${opts.archived ? 'NOT NULL' : 'NULL'}${bounds ? ' AND created_at >= ? AND created_at < ?' : ''}
    ORDER BY (picture_number GLOB '*[^0-9]*'), CAST(picture_number AS INTEGER), picture_number COLLATE NOCASE, created_at, id
  `).all(...(bounds ? [bounds.start, bounds.end] : [])) as SignupRow[];

  // Families often sign up twice for one picture: count rows sharing a number in the same year
  const key = (row: SignupRow) => `${signupYear(row.created_at)}|${row.picture_number.trim().toLowerCase().replace(/^#\s*/, '')}`;
  const shared = new Map<string, number>();
  for (const row of rows) shared.set(key(row), (shared.get(key(row)) ?? 0) + 1);
  return rows.map((row) => ({ ...row, same_number_count: shared.get(key(row)) }));
}

/** The years that have archived sign-ups, newest first */
export function listArchiveYears(db: Db): number[] {
  const rows = db.prepare('SELECT created_at FROM santa_photo_signups WHERE archived_at IS NOT NULL').all() as { created_at: string }[];
  const years = new Set<number>();
  for (const row of rows) {
    const year = signupYear(row.created_at);
    if (year !== null) years.add(year);
  }
  return [...years].sort((a, b) => b - a);
}

/** Corrects a sign-up's details (the admin fixing a typo). Returns false when the sign-up does not exist. */
export function updateSignup(db: Db, id: number, value: SignupValue): boolean {
  return db.prepare(`
    UPDATE santa_photo_signups
    SET first_name = ?, last_name = ?, email = ?, phone = ?, picture_number = ?, second_email = ?
    WHERE id = ?
  `).run(value.firstName, value.lastName, value.email, value.phone, value.pictureNumber, value.secondEmail || null, id).changes > 0;
}

/** Archive or restore one sign-up; false if there is no such row */
export function setArchived(db: Db, id: number, archived: boolean): boolean {
  const result = db.prepare(
    archived
      ? `UPDATE santa_photo_signups SET archived_at = CURRENT_TIMESTAMP WHERE id = ? AND archived_at IS NULL`
      : `UPDATE santa_photo_signups SET archived_at = NULL WHERE id = ?`
  ).run(id);
  if (result.changes > 0) return true;
  // Archiving a row that is already archived changes nothing, but the row exists
  return db.prepare('SELECT 1 FROM santa_photo_signups WHERE id = ?').get(id) !== undefined;
}

/** Archive every active sign-up; returns how many */
export function archiveAllActive(db: Db): number {
  return db.prepare('UPDATE santa_photo_signups SET archived_at = CURRENT_TIMESTAMP WHERE archived_at IS NULL').run().changes;
}

// ── Photos: the operator uploads several per sign-up and the visitor gets one private download link ──

/** Largest photo accepted (the original is kept, so this is generous) */
export const PHOTO_MAX_BYTES = 25 * 1024 * 1024;

/** Most photos one sign-up can hold */
export const PHOTOS_PER_SIGNUP_MAX = 10;

/** How long an emailed link works */
export const PHOTO_LINK_DAYS = 30;

const PHOTO_FILE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/;
const PHOTO_ATTEMPTS = { max: 100, windowMs: 10 * 60 * 1000 };

export const PHOTO_CONTENT_TYPES: Record<string, string> = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

/**
 * The folder photos are kept in. SANTA_PHOTOS_DIR (for example a second disk) must already exist: if the disk
 * is not mounted, uploads fail instead of quietly filling the system disk. Without it, data/santa-photos
 * (outside public/, so a file can never be fetched by guessing its address) is created on first use.
 */
export function ensurePhotosDir(): string {
  const configured = process.env.SANTA_PHOTOS_DIR?.trim();
  if (!configured) {
    const dir = path.join(process.cwd(), 'data', 'santa-photos');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  const dir = path.resolve(configured);
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('The photo folder is not available. Check that the disk is mounted.');
  }
  // Anything under public/ is served to everyone, which would bypass the private link and its expiry.
  // Checked as typed and as resolved: public/photos can be a link to the mounted disk, and Next follows it.
  const publicDir = path.join(process.cwd(), 'public');
  const publicReal = fs.existsSync(publicDir) ? fs.realpathSync(publicDir) : publicDir;
  if (isInside(publicDir, dir) || isInside(publicReal, dir) || isInside(publicReal, fs.realpathSync(dir))) {
    throw new Error('SANTA_PHOTOS_DIR must not be inside the public folder.');
  }
  return dir;
}

/** Is `child` the same folder as `parent` or somewhere under it? */
export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

/** The path of a stored photo, or null if the name is not one this app made */
export function photoFilePath(file: string): string | null {
  return PHOTO_FILE_PATTERN.test(file) ? path.join(ensurePhotosDir(), file) : null;
}

/** A new server-made file name for a photo in this format (no part of it comes from the upload) */
export function newPhotoFileName(extension: string): string {
  return `${crypto.randomUUID()}.${extension}`;
}

/**
 * Delete a stored photo file. True when it is gone: deleted now, or already missing from a folder that is
 * there. False when it could not be done (the disk is away, read-only, ...), so the caller keeps its record to retry.
 */
export function deletePhotoFile(file: string | null): boolean {
  if (!file) return true;
  if (!PHOTO_FILE_PATTERN.test(file)) return false;
  try {
    fs.unlinkSync(path.join(ensurePhotosDir(), file));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    console.error('[Santa photos] Could not delete a photo file:', error instanceof Error ? error.message : error);
    return false;
  }
}

/** Largest picture, in pixels, that is decoded to check it (phone photos are far smaller); stops decompression bombs */
const PHOTO_MAX_PIXELS = 100_000_000;

/**
 * jpg, png or webp judged from the bytes (not the type the browser claimed); null for anything else, GIF and SVG
 * included. The picture is fully decoded, so a cut-off or damaged file is refused before it replaces a good one.
 */
export async function detectPhotoFormat(buffer: Buffer): Promise<'jpg' | 'png' | 'webp' | null> {
  try {
    const image = sharp(buffer, { limitInputPixels: PHOTO_MAX_PIXELS });
    const { format } = await image.metadata();
    if (format !== 'jpeg' && format !== 'png' && format !== 'webp') return null;
    await image.stats();
    return format === 'jpeg' ? 'jpg' : format;
  } catch {
    return null;
  }
}

/** Longest side of the preview shown on the download page */
export const PHOTO_THUMB_PIXELS = 480;

/**
 * A small preview JPEG of a stored photo: turned the right way up from its EXIF orientation, and re-encoded, so
 * what a visitor's browser shows is never the uploaded file itself. Made when asked (JPEGs are shrunk while
 * they are read, so it is quick) and not stored, so there is nothing more to delete with the photo.
 */
export async function makePhotoThumbnail(filePath: string): Promise<Buffer> {
  return sharp(filePath, { limitInputPixels: PHOTO_MAX_PIXELS })
    .rotate()
    .resize(PHOTO_THUMB_PIXELS, PHOTO_THUMB_PIXELS, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 75 })
    .toBuffer();
}

function newToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

function linkExpiry(now: Date): string {
  return toDbTimestamp(new Date(now.getTime() + PHOTO_LINK_DAYS * 24 * 60 * 60 * 1000));
}

/** The page the emailed link opens. It must point at the public site, never at a request's Host header. */
export function photoDownloadUrl(baseUrl: string, token: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/santa-photos/download?token=${encodeURIComponent(token)}`;
}

/** Name and address for the "your photo is ready" email; null if there is no such sign-up */
export function getPhotoContact(db: Db, id: number): { email: string; pictureNumber: string } | null {
  const row = db.prepare('SELECT email, picture_number FROM santa_photo_signups WHERE id = ?').get(id) as
    { email: string; picture_number: string } | undefined;
  return row ? { email: row.email, pictureNumber: row.picture_number } : null;
}

export type AddPhotoResult = 'ok' | 'full' | 'missing';

/**
 * Record a stored photo for a sign-up. 'full' when it already holds PHOTOS_PER_SIGNUP_MAX, 'missing' if there
 * is no such sign-up; the caller then deletes the file it wrote. The count and the insert are one step, so
 * uploads sent in parallel cannot pass the limit together.
 */
export function addPhoto(db: Db, id: number, file: string): AddPhotoResult {
  return db.transaction((): AddPhotoResult => {
    if (!db.prepare('SELECT 1 FROM santa_photo_signups WHERE id = ?').get(id)) return 'missing';
    const { count } = db.prepare('SELECT COUNT(*) AS count FROM santa_photo_files WHERE signup_id = ?').get(id) as { count: number };
    if (count >= PHOTOS_PER_SIGNUP_MAX) return 'full';
    db.prepare('INSERT INTO santa_photo_files (signup_id, file) VALUES (?, ?)').run(id, file);
    return 'ok';
  })();
}

/**
 * A new link (and 30 more days) that opens all of a sign-up's photos; any earlier link stops working. This is
 * also the first "send": a sign-up has no link until it is asked for. Null if the sign-up has no photos.
 * With onlyIfNoLink the link is only made when there is none yet, decided in the same statement, so two
 * admin pages finishing an upload at once email one link and not two (the second would cancel the first).
 */
export function renewPhotoLink(db: Db, id: number, now: Date = new Date(), opts: { onlyIfNoLink?: boolean } = {}): string | null {
  const token = newToken();
  // One step, so an old link is never replaced without being remembered as replaced
  return db.transaction((): string | null => {
    const old = db.prepare('SELECT photo_token_hash AS hash FROM santa_photo_signups WHERE id = ?').get(id) as { hash: string | null } | undefined;
    const result = db.prepare(`
      UPDATE santa_photo_signups
      SET photo_token_hash = ?, photo_expires_at = ?, photo_email_status = 'pending', photo_email_message_id = NULL, photo_email_error = NULL, photo_opened_at = NULL
      WHERE id = ? AND EXISTS (SELECT 1 FROM santa_photo_files WHERE signup_id = ?)${opts.onlyIfNoLink ? ' AND photo_token_hash IS NULL' : ''}
    `).run(hashToken(token), linkExpiry(now), id, id);
    if (result.changes !== 1) return null;
    if (old?.hash) endLink(db, old.hash, 'replaced');
    return token;
  })();
}

/** Why a link that once worked does not any more */
export type LinkEnd = 'removed' | 'replaced';

/** Remember that this link (by its hash) ended, and why, so the visitor can be told. The caller runs this in the same transaction as the change. */
function endLink(db: Db, tokenHash: string, reason: LinkEnd): void {
  db.prepare('INSERT OR REPLACE INTO santa_photo_ended_links (token_hash, reason) VALUES (?, ?)').run(tokenHash, reason);
}

/** Record how sending the link went. Matched on the token that was sent, so a slow send cannot overwrite a newer link's status or one that was removed. */
export function setPhotoEmailStatus(db: Db, id: number, token: string, status: PhotoEmailStatus, messageId: string | null = null): void {
  db.prepare(
    'UPDATE santa_photo_signups SET photo_email_status = ?, photo_email_message_id = ?, photo_email_error = NULL WHERE id = ? AND photo_token_hash = ?'
  ).run(status, messageId, id, hashToken(token));
}

/**
 * Erase one year's ARCHIVED sign-ups for good: names, email, phone, IP address and photos. Each sign-up's photo
 * files are deleted first, and the sign-up is only erased once none is left, so a failed file delete (disk away)
 * keeps that sign-up to retry. Active sign-ups are never touched. Links of erased sign-ups end as 'removed'.
 */
export function deleteArchivedYear(db: Db, year: number, deleteFile: (file: string) => boolean = deletePhotoFile): { deleted: number; failed: number } {
  const { start, end } = yearBounds(year);
  const rows = db.prepare(
    'SELECT id FROM santa_photo_signups WHERE archived_at IS NOT NULL AND created_at >= ? AND created_at < ?'
  ).all(start, end) as { id: number }[];
  let deleted = 0;
  let failed = 0;
  for (const { id } of rows) {
    if (removePhotos(db, id, deleteFile) === 'failed') {
      failed += 1;
      continue;
    }
    // Still archived and still without photos (it may have been restored or given photos since the list was read)
    deleted += db.prepare(`
      DELETE FROM santa_photo_signups
      WHERE id = ? AND archived_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM santa_photo_files WHERE signup_id = ?)
    `).run(id, id).changes;
  }
  return { deleted, failed };
}

/** A sign-up with no photos left has nothing for a link to open: end the link (remembered as 'removed') and forget it */
function clearLinkIfEmpty(db: Db, id: number): void {
  db.transaction(() => {
    const row = db.prepare(`
      SELECT photo_token_hash AS hash FROM santa_photo_signups
      WHERE id = ? AND NOT EXISTS (SELECT 1 FROM santa_photo_files WHERE signup_id = ?)
    `).get(id, id) as { hash: string | null } | undefined;
    if (!row) return; // it still has photos
    if (row.hash) endLink(db, row.hash, 'removed');
    db.prepare(`
      UPDATE santa_photo_signups
      SET photo_token_hash = NULL, photo_expires_at = NULL, photo_email_status = NULL, photo_email_message_id = NULL, photo_email_error = NULL, photo_opened_at = NULL
      WHERE id = ?
    `).run(id);
  })();
}

/** Forget one photo whose file is gone and, if it was the last, the link, in one step so a stop in between cannot leave a link with no photos */
function forgetPhoto(db: Db, photoId: number, signupId: number): void {
  db.transaction(() => {
    db.prepare('DELETE FROM santa_photo_files WHERE id = ?').run(photoId);
    clearLinkIfEmpty(db, signupId);
  })();
}

/**
 * Delete all of a sign-up's photo files, then forget them. A photo's record is only cleared once its file is really
 * gone, so a failed delete (disk away or read-only) can be retried; the others are removed anyway. 'none' = no photos.
 */
export function removePhotos(db: Db, id: number, deleteFile: (file: string) => boolean = deletePhotoFile): 'removed' | 'none' | 'failed' {
  const rows = db.prepare('SELECT id, file FROM santa_photo_files WHERE signup_id = ?').all(id) as { id: number; file: string }[];
  if (rows.length === 0) return 'none';
  let failed = 0;
  for (const row of rows) {
    if (deleteFile(row.file)) forgetPhoto(db, row.id, id);
    else failed += 1;
  }
  return failed > 0 ? 'failed' : 'removed';
}

/**
 * Delete the photos of archived sign-ups, all of them or only one year's (the sign-ups stay). Counts photos; one
 * whose file could not be deleted keeps its record, so it can be retried.
 */
export function removeArchivedPhotos(db: Db, deleteFile: (file: string) => boolean = deletePhotoFile, year?: number): { deleted: number; failed: number } {
  const bounds = year === undefined ? null : yearBounds(year);
  const rows = db.prepare(`
    SELECT f.id, f.file, f.signup_id
    FROM santa_photo_files f JOIN santa_photo_signups s ON s.id = f.signup_id
    WHERE s.archived_at IS NOT NULL${bounds ? ' AND s.created_at >= ? AND s.created_at < ?' : ''}
  `).all(...(bounds ? [bounds.start, bounds.end] : [])) as { id: number; file: string; signup_id: number }[];
  let deleted = 0;
  let failed = 0;
  for (const row of rows) {
    if (deleteFile(row.file)) {
      forgetPhoto(db, row.id, row.signup_id);
      deleted += 1;
    } else {
      failed += 1;
    }
  }
  return { deleted, failed };
}

/** What can be wrong with a link; each has its own message for the visitor */
export type PhotoLinkProblem = 'expired' | 'removed' | 'replaced' | 'invalid';

export const PHOTO_LINK_MESSAGES: Record<PhotoLinkProblem, string> = {
  expired: 'This link has expired. Please contact us and we will send you a new one.',
  removed: 'These pictures have been deleted and are no longer available. Please contact us if you still need them.',
  replaced: 'This link has been replaced by a newer one. Please use the link in the latest email we sent you, or contact us if it did not arrive.',
  invalid: 'This link is not valid. Please open the whole link from the email.',
};

export type PhotoLookup =
  | { status: 'ok'; pictureNumber: string; photos: { id: number; file: string }[] }
  | { status: PhotoLinkProblem };

/**
 * The photos a link's token opens, oldest first. Looking does not use the link up: it works until it expires.
 * A link that no longer opens anything says why: expired, its photos were deleted, or a newer link replaced it.
 * Only a token that was never one of ours is 'invalid'.
 */
export function findPhotoByToken(db: Db, token: unknown, now: Date = new Date()): PhotoLookup {
  if (!isConfirmTokenShape(token)) return { status: 'invalid' };
  const tokenHash = hashToken(token);
  const row = db.prepare(`
    SELECT id, picture_number, photo_expires_at FROM santa_photo_signups WHERE photo_token_hash = ?
  `).get(tokenHash) as { id: number; picture_number: string; photo_expires_at: string | null } | undefined;
  if (!row || !row.photo_expires_at) {
    const ended = db.prepare('SELECT reason FROM santa_photo_ended_links WHERE token_hash = ?').get(tokenHash) as { reason: LinkEnd } | undefined;
    return { status: ended?.reason ?? 'invalid' };
  }
  if (row.photo_expires_at <= toDbTimestamp(now)) return { status: 'expired' };
  const photos = db.prepare('SELECT id, file FROM santa_photo_files WHERE signup_id = ? ORDER BY id').all(row.id) as { id: number; file: string }[];
  if (photos.length === 0) return { status: 'invalid' };
  return { status: 'ok', pictureNumber: row.picture_number, photos };
}

/** Notes the first time the current link's page was opened. Never throws: the visitor gets the page either way. */
export function markPhotoPageOpened(db: Db, token: unknown, now: Date = new Date()): void {
  if (!isConfirmTokenShape(token)) return;
  try {
    db.prepare('UPDATE santa_photo_signups SET photo_opened_at = ? WHERE photo_token_hash = ? AND photo_opened_at IS NULL')
      .run(toDbTimestamp(now), hashToken(token));
  } catch (error) {
    console.error('Could not record that a photo page was opened:', error);
  }
}

/** Notes that a photo's full-size file was sent. Never throws: the download goes ahead either way. */
export function markPhotoDownloaded(db: Db, photoId: number, now: Date = new Date()): void {
  try {
    db.prepare('UPDATE santa_photo_files SET downloaded_at = ? WHERE id = ?').run(toDbTimestamp(now), photoId);
  } catch (error) {
    console.error('Could not record a photo download:', error);
  }
}

const photoAttempts = new Map<string, { count: number; windowStart: number }>();

/** Per-IP limit on photo downloads: 100 per 10 minutes (a family on one wifi, ten photos each) */
export function allowPhotoAttempt(ip: string, now = Date.now()): boolean {
  for (const [key, entry] of photoAttempts) {
    if (now - entry.windowStart >= PHOTO_ATTEMPTS.windowMs) photoAttempts.delete(key);
  }
  const entry = photoAttempts.get(ip) ?? { count: 0, windowStart: now };
  if (entry.count >= PHOTO_ATTEMPTS.max) return false;
  entry.count += 1;
  photoAttempts.set(ip, entry);
  return true;
}

/** One quoted CSV field. A leading = + - @ tab or CR would be run as a formula by a spreadsheet, so it gets a ' in front. */
function csvField(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function signupsToCsv(rows: SignupRow[]): string {
  const header = ['Picture number', 'First name', 'Last name', 'Email', 'Second email', 'Phone', 'Signed up'].map(csvField).join(',');
  const lines = rows.map((row) =>
    [row.picture_number, row.first_name, row.last_name, row.email, row.second_email ?? '', row.phone, utcSqlToLocal(row.created_at)]
      .map(csvField)
      .join(',')
  );
  // BOM so Excel reads names with accents correctly
  return '﻿' + [header, ...lines].join('\r\n') + '\r\n';
}
