// API Route: Pictures with Santa sign-ups (admin only)
//   GET   list (?view=archived for the archive, ?year=2026 for one year, ?format=csv to download);
//         ?years=1 lists the years that have archived sign-ups
//   PATCH archive or restore one sign-up ({ id, archived }), or archive all active ones ({ archiveAll: true });
//         correct a sign-up's details ({ id, edit: { firstName, lastName, email, phone, pictureNumber } });
//         email a new photo link ({ id, resendPhoto: true }), or only a first one ({ id, sendPhotoLink: true });
//         delete the photos of archived sign-ups, all or one year's ({ deleteArchivedPhotos: true, year? })
//   DELETE ?year=2026 erase that year's ARCHIVED sign-ups for good, photos included

import { NextRequest, NextResponse, after } from 'next/server';
import db from '@/lib/database';
import { requireAdminWithRateLimit } from '@/lib/auth-helpers';
import { localDateStamp } from '@/lib/analytics-time';
import { sendSantaPhotoReady } from '@/lib/email-service';
import {
  archiveAllActive,
  deleteArchivedYear,
  getPhotoContact,
  listArchiveYears,
  listSignups,
  parseYear,
  PHOTO_LINK_DAYS,
  photoDownloadUrl,
  removeArchivedPhotos,
  renewPhotoLink,
  setArchived,
  setPhotoEmailStatus,
  signupsToCsv,
  updateSignup,
  validateSignup,
} from '@/lib/santa-photos';
import { getSetting } from '@/lib/settings';

async function checkAdmin(request: NextRequest): Promise<NextResponse | null> {
  try {
    await requireAdminWithRateLimit(request);
    return null;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unauthorized';
    return NextResponse.json({ error: message }, { status: message.startsWith('Rate limit') ? 429 : 401 });
  }
}

export async function GET(request: NextRequest) {
  const denied = await checkAdmin(request);
  if (denied) return denied;

  try {
    const params = new URL(request.url).searchParams;
    if (params.get('years') === '1') {
      return NextResponse.json({ years: listArchiveYears(db) }, { headers: { 'Cache-Control': 'no-store' } });
    }
    const archived = params.get('view') === 'archived';
    // No year in the address means all years; a year that is there must be a plain one
    const year = parseYear(params.get('year') ?? undefined);
    if (year === null) {
      return NextResponse.json({ error: 'Invalid year' }, { status: 400 });
    }
    const rows = listSignups(db, { archived, year });

    if (params.get('format') === 'csv') {
      return new NextResponse(signupsToCsv(rows), {
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="santa-photos${archived ? '-archived' : ''}${year ? `-${year}` : ''}-${localDateStamp()}.csv"`,
          'Cache-Control': 'no-store',
        },
      });
    }

    return NextResponse.json(rows, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('Error loading Pictures with Santa sign-ups:', error);
    return NextResponse.json({ error: 'Failed to load sign-ups' }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest) {
  const denied = await checkAdmin(request);
  if (denied) return denied;

  try {
    const body: unknown = await request.json().catch(() => null);
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    }
    const { id, archived, archiveAll, resendPhoto, sendPhotoLink, deleteArchivedPhotos, year, edit } = body as {
      id?: unknown; archived?: unknown; archiveAll?: unknown; resendPhoto?: unknown; sendPhotoLink?: unknown; deleteArchivedPhotos?: unknown; year?: unknown; edit?: unknown;
    };

    if (archiveAll === true) {
      return NextResponse.json({ success: true, archived: archiveAllActive(db) });
    }

    if (deleteArchivedPhotos === true) {
      // All years only when the field is left out; an explicit null, "" or odd value is refused, not read as "all"
      const onlyYear = parseYear(year);
      if (onlyYear === null) {
        return NextResponse.json({ error: 'Invalid year' }, { status: 400 });
      }
      return NextResponse.json({ success: true, ...removeArchivedPhotos(db, undefined, onlyYear) });
    }

    if (edit !== undefined) {
      if (typeof id !== 'number' || !Number.isInteger(id) || id < 1 || typeof edit !== 'object' || edit === null || Array.isArray(edit)) {
        return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
      }
      // The same checks as the public form, so an edit cannot store what a sign-up could not
      const result = validateSignup(edit);
      if (!result.ok) {
        return NextResponse.json({ error: result.errors.join('. ') + '.', details: result.errors }, { status: 400 });
      }
      if (!updateSignup(db, id, result.value)) {
        return NextResponse.json({ error: 'Sign-up not found' }, { status: 404 });
      }
      return NextResponse.json({ success: true });
    }

    // resendPhoto: always a new link (the old one stops working). sendPhotoLink: only if the sign-up has no link
    // yet, decided here and not by the page, so two pages finishing an upload together email one link.
    if (resendPhoto === true || sendPhotoLink === true) {
      if (typeof id !== 'number' || !Number.isInteger(id) || id < 1) {
        return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
      }
      // The link must point at the public site, never at the request's Host header
      const baseUrl = process.env.NEXTAUTH_URL;
      if (!baseUrl) {
        return NextResponse.json({ error: 'NEXTAUTH_URL is not set, so the download link cannot be made.' }, { status: 500 });
      }
      const contact = getPhotoContact(db, id);
      const token = contact ? renewPhotoLink(db, id, new Date(), { onlyIfNoLink: sendPhotoLink === true }) : null;
      if (!contact) {
        return NextResponse.json({ error: 'Sign-up not found' }, { status: 404 });
      }
      if (!token) {
        // A link already exists (or there is nothing to send): nothing is emailed
        if (sendPhotoLink === true) return NextResponse.json({ success: true, sent: false });
        return NextResponse.json({ error: 'There is no photo for that sign-up' }, { status: 404 });
      }
      const siteName = getSetting('site_name') ?? '';
      const downloadUrl = photoDownloadUrl(baseUrl, token);
      after(async () => {
        const { sent, messageId } = await sendSantaPhotoReady({
          email: contact.email,
          pictureNumber: contact.pictureNumber,
          siteName,
          downloadUrl,
          days: PHOTO_LINK_DAYS,
        }).catch(() => ({ sent: false, messageId: null }));
        setPhotoEmailStatus(db, id, token, sent ? 'sent' : 'failed', messageId);
      });
      return NextResponse.json({ success: true, sent: true });
    }

    if (typeof id !== 'number' || !Number.isInteger(id) || id < 1 || typeof archived !== 'boolean') {
      return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    }
    if (!setArchived(db, id, archived)) {
      return NextResponse.json({ error: 'Sign-up not found' }, { status: 404 });
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Error updating Pictures with Santa sign-up:', error);
    return NextResponse.json({ error: 'Failed to update the sign-up' }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  const denied = await checkAdmin(request);
  if (denied) return denied;

  try {
    // Always one named year, never "all": erasing sign-ups for good must be a deliberate, narrow step
    // Exactly one year: with ?year=2025&year=2026 it would be unclear which one is meant
    const years = new URL(request.url).searchParams.getAll('year');
    const year = years.length === 1 ? parseYear(years[0]) : undefined;
    if (year === undefined || year === null) {
      return NextResponse.json({ error: 'A year is required' }, { status: 400 });
    }
    return NextResponse.json({ success: true, ...deleteArchivedYear(db, year) });
  } catch (error) {
    console.error('Error erasing a year of Pictures with Santa sign-ups:', error);
    return NextResponse.json({ error: 'Failed to erase the sign-ups' }, { status: 500 });
  }
}
