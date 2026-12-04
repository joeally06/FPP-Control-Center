// API Route: the photos for a Pictures with Santa sign-up (admin only)
//   POST   multipart { id, file }: keep the original as one more photo of that sign-up (the page sends several,
//          one request each, and then asks once for the link to be emailed: PATCH resendPhoto in ../route.ts)
//   DELETE ?id=N: remove all of the sign-up's photos (the sign-up stays)

import { NextRequest, NextResponse } from 'next/server';
import { writeFile } from 'fs/promises';
import path from 'path';
import db from '@/lib/database';
import { requireAdminWithRateLimit } from '@/lib/auth-helpers';
import {
  addPhoto,
  deletePhotoFile,
  detectPhotoFormat,
  ensurePhotosDir,
  getPhotoContact,
  newPhotoFileName,
  PHOTO_MAX_BYTES,
  PHOTOS_PER_SIGNUP_MAX,
  removePhotos,
} from '@/lib/santa-photos';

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
    if (!getPhotoContact(db, id)) {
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
    let result: ReturnType<typeof addPhoto>;
    try {
      await writeFile(path.join(dir, fileName), buffer, { flag: 'wx' });
      result = addPhoto(db, id, fileName);
    } catch (error) {
      // A half-written file nothing points at. Not on EEXIST: that file is someone else's, not this request's.
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') deletePhotoFile(fileName);
      throw error;
    }
    if (result === 'full') {
      deletePhotoFile(fileName);
      return NextResponse.json({ error: `A sign-up can hold ${PHOTOS_PER_SIGNUP_MAX} photos. Remove the photos to start over.` }, { status: 409 });
    }
    if (result === 'missing') {
      deletePhotoFile(fileName);
      return NextResponse.json({ error: 'Sign-up not found' }, { status: 404 });
    }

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
    const result = removePhotos(db, id);
    if (result === 'none') {
      return NextResponse.json({ error: 'There are no photos for that sign-up' }, { status: 404 });
    }
    if (result === 'failed') {
      return NextResponse.json({ error: 'Some photo files could not be deleted. Check that the photo disk is mounted and writable, then try again.' }, { status: 503 });
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Error removing Pictures with Santa photos:', error);
    return NextResponse.json({ error: 'Failed to remove the photos' }, { status: 500 });
  }
}
