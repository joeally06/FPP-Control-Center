// API Route: the photo for a Pictures with Santa sign-up (admin only)
//   POST   multipart { id, file }: keep the original, make a new private link and email it to the visitor
//   DELETE ?id=N: remove the photo (the sign-up stays)

import { NextRequest, NextResponse, after } from 'next/server';
import { writeFile } from 'fs/promises';
import path from 'path';
import db from '@/lib/database';
import { requireAdminWithRateLimit } from '@/lib/auth-helpers';
import { sendSantaPhotoReady } from '@/lib/email-service';
import {
  attachPhoto,
  deletePhotoFile,
  detectPhotoFormat,
  ensurePhotosDir,
  getPhotoContact,
  newPhotoFileName,
  PHOTO_LINK_DAYS,
  PHOTO_MAX_BYTES,
  photoDownloadUrl,
  removePhoto,
  setPhotoEmailStatus,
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

export async function POST(request: NextRequest) {
  const denied = await checkAdmin(request);
  if (denied) return denied;

  try {
    // The link in the email must point at the public site, never at the request's Host header
    const baseUrl = process.env.NEXTAUTH_URL;
    if (!baseUrl) {
      console.error('[Santa photos] NEXTAUTH_URL is not set - cannot build the download link');
      return NextResponse.json({ error: 'NEXTAUTH_URL is not set, so the download link cannot be made.' }, { status: 500 });
    }

    const form = await request.formData().catch(() => null);
    const id = Number(form?.get('id'));
    const file = form?.get('file');
    if (!Number.isInteger(id) || id < 1 || !(file instanceof File)) {
      return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    }
    if (file.size === 0) {
      return NextResponse.json({ error: 'That file is empty.' }, { status: 400 });
    }
    if (file.size > PHOTO_MAX_BYTES) {
      return NextResponse.json({ error: `That file is too large (the limit is ${PHOTO_MAX_BYTES / 1024 / 1024} MB).` }, { status: 400 });
    }
    const contact = getPhotoContact(db, id);
    if (!contact) {
      return NextResponse.json({ error: 'Sign-up not found' }, { status: 404 });
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    const extension = await detectPhotoFormat(buffer);
    if (!extension) {
      return NextResponse.json({ error: 'The picture must be a JPEG, PNG or WebP file.' }, { status: 400 });
    }

    let dir: string;
    try {
      dir = ensurePhotosDir();
    } catch (error) {
      return NextResponse.json({ error: error instanceof Error ? error.message : 'The photo folder is not available.' }, { status: 503 });
    }

    // A name of its own: nothing from the upload ends up in the path. 'wx' refuses to write over a file.
    const fileName = newPhotoFileName(extension);
    let attached: ReturnType<typeof attachPhoto>;
    try {
      await writeFile(path.join(dir, fileName), buffer, { flag: 'wx' });
      attached = attachPhoto(db, id, fileName);
    } catch (error) {
      // A half-written file nothing points at. Not on EEXIST: that file is someone else's, not this request's.
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') deletePhotoFile(fileName);
      throw error;
    }
    if (!attached) {
      deletePhotoFile(fileName);
      return NextResponse.json({ error: 'Sign-up not found' }, { status: 404 });
    }
    // The replaced file is no longer used by anything; if it cannot be deleted now, deletePhotoFile logs it
    deletePhotoFile(attached.oldFile);

    // After the answer is sent, so the operator is not kept waiting on the mail server. A failed email
    // never loses the photo: it is flagged, and "Resend link" tries again.
    const siteName = getSetting('site_name') ?? '';
    const { token } = attached;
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

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Error saving a Pictures with Santa photo:', error);
    return NextResponse.json({ error: 'Failed to save the photo' }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  const denied = await checkAdmin(request);
  if (denied) return denied;

  try {
    const id = Number(new URL(request.url).searchParams.get('id'));
    if (!Number.isInteger(id) || id < 1) {
      return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    }
    const result = removePhoto(db, id);
    if (result === 'none') {
      return NextResponse.json({ error: 'There is no photo for that sign-up' }, { status: 404 });
    }
    if (result === 'failed') {
      return NextResponse.json({ error: 'The photo file could not be deleted. Check that the photo disk is mounted and writable, then try again.' }, { status: 503 });
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Error removing a Pictures with Santa photo:', error);
    return NextResponse.json({ error: 'Failed to remove the photo' }, { status: 500 });
  }
}
