// Pictures with Santa sign-ups: validation, storage and CSV export.
// Functions take the database so tests can use a throwaway one (same pattern as lib/trivia-game.ts).

import type Database from 'better-sqlite3';
import validator from 'validator';
import DOMPurify from 'isomorphic-dompurify';
import { utcSqlToLocal } from './analytics-time';

type Db = Database.Database;

export interface SignupInput {
  firstName?: unknown;
  lastName?: unknown;
  email?: unknown;
  phone?: unknown;
  pictureNumber?: unknown;
}

export interface SignupValue {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  pictureNumber: string;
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
}

/** pending = being sent, skipped = the daily email limit was reached; null = saved before receipts existed */
export type EmailStatus = 'pending' | 'sent' | 'failed' | 'skipped';

/** Sign-ups accepted per IP address per hour (room for a family on one phone, stops a script) */
export const SIGNUPS_PER_IP_PER_HOUR = 10;

/** Receipt emails sent per day for all visitors together (UTC day). Past it, sign-ups are still saved but get no email. */
export const RECEIPT_EMAILS_PER_DAY = 200;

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

export function validateSignup(input: SignupInput): { ok: true; value: SignupValue } | { ok: false; errors: string[] } {
  const errors: string[] = [];

  const firstName = validateName(input.firstName, 'First name', errors);
  const lastName = validateName(input.lastName, 'Last name', errors);

  let email = '';
  const rawEmail = typeof input.email === 'string' ? input.email.trim() : '';
  if (!rawEmail) {
    errors.push('Email address is required');
  } else if (rawEmail.length > 254 || /[\r\n<>{}[\]\\]/.test(rawEmail) || !validator.isEmail(rawEmail)) {
    errors.push('Please enter a valid email address');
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
  return { ok: true, value: { firstName, lastName, email, phone, pictureNumber } };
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
    `SELECT COUNT(*) AS c FROM santa_photo_signups WHERE email_status IN ('pending', 'sent', 'failed') AND created_at >= ?`
  ).get(now.toISOString().slice(0, 10)) as { c: number }).c;
  const sendEmail = emailsToday < RECEIPT_EMAILS_PER_DAY;

  const result = db.prepare(`
    INSERT INTO santa_photo_signups (first_name, last_name, email, phone, picture_number, ip_address, email_status)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(value.firstName, value.lastName, value.email, value.phone, value.pictureNumber, ip, sendEmail ? 'pending' : 'skipped');
  return { id: Number(result.lastInsertRowid), sendEmail };
}

export function setEmailStatus(db: Db, id: number, status: EmailStatus): void {
  db.prepare('UPDATE santa_photo_signups SET email_status = ? WHERE id = ?').run(status, id);
}

/** Newest first; the active list by default, or the archived one */
export function listSignups(db: Db, opts: { archived?: boolean } = {}): SignupRow[] {
  return db.prepare(`
    SELECT id, first_name, last_name, email, phone, picture_number, created_at, email_status, archived_at
    FROM santa_photo_signups
    WHERE archived_at IS ${opts.archived ? 'NOT NULL' : 'NULL'}
    ORDER BY created_at DESC, id DESC
  `).all() as SignupRow[];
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

/** One quoted CSV field. A leading = + - @ tab or CR would be run as a formula by a spreadsheet, so it gets a ' in front. */
function csvField(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function signupsToCsv(rows: SignupRow[]): string {
  const header = ['Picture number', 'First name', 'Last name', 'Email', 'Phone', 'Signed up'].map(csvField).join(',');
  const lines = rows.map((row) =>
    [row.picture_number, row.first_name, row.last_name, row.email, row.phone, utcSqlToLocal(row.created_at)]
      .map(csvField)
      .join(',')
  );
  // BOM so Excel reads names with accents correctly
  return '﻿' + [header, ...lines].join('\r\n') + '\r\n';
}
