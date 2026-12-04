// API Route: Pictures with Santa sign-ups (admin only)
//   GET   list (?view=archived for the archive, ?format=csv to download)
//   PATCH archive or restore one sign-up ({ id, archived }), or archive all active ones ({ archiveAll: true });
//         email a new photo link ({ id, resendPhoto: true }), or only a first one ({ id, sendPhotoLink: true });
//         delete the photos of archived sign-ups ({ deleteArchivedPhotos: true })

import { NextRequest, NextResponse, after } from 'next/server';
import db from '@/lib/database';
import { requireAdminWithRateLimit } from '@/lib/auth-helpers';
import { localDateStamp } from '@/lib/analytics-time';
import { sendSantaPhotoReady } from '@/lib/email-service';
import {
  archiveAllActive,
  getPhotoContact,
  listSignups,
  PHOTO_LINK_DAYS,
  photoDownloadUrl,
  removeArchivedPhotos,
  renewPhotoLink,
  setArchived,
  setPhotoEmailStatus,
  signupsToCsv,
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
    const archived = params.get('view') === 'archived';
    const rows = listSignups(db, { archived });

    if (params.get('format') === 'csv') {
      return new NextResponse(signupsToCsv(rows), {
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="santa-photos${archived ? '-archived' : ''}-${localDateStamp()}.csv"`,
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
    const { id, archived, archiveAll, resendPhoto, sendPhotoLink, deleteArchivedPhotos } = body as {
      id?: unknown; archived?: unknown; archiveAll?: unknown; resendPhoto?: unknown; sendPhotoLink?: unknown; deleteArchivedPhotos?: unknown;
    };

    if (archiveAll === true) {
      return NextResponse.json({ success: true, archived: archiveAllActive(db) });
    }

    if (deleteArchivedPhotos === true) {
      return NextResponse.json({ success: true, ...removeArchivedPhotos(db) });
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
        const sent = await sendSantaPhotoReady({
          email: contact.email,
          pictureNumber: contact.pictureNumber,
          siteName,
          downloadUrl,
          days: PHOTO_LINK_DAYS,
        }).catch(() => false);
        setPhotoEmailStatus(db, id, token, sent ? 'sent' : 'failed');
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
