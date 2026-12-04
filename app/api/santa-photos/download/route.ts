// API Route: download a Pictures with Santa photo (public, by the private link in the email)
//   GET ?token=...&photo=ID  streams that photo's original file as a download (the photo must belong to the link's sign-up)

import { NextRequest, NextResponse } from 'next/server';
import { open } from 'fs/promises';
import { Readable } from 'stream';
import db from '@/lib/database';
import { getClientIP } from '@/lib/rate-limit';
import { allowPhotoAttempt, findPhotoByToken, PHOTO_CONTENT_TYPES, photoFilePath } from '@/lib/santa-photos';

const NOT_FOUND = { error: 'This link is not valid or has expired.' };

export async function GET(request: NextRequest) {
  try {
    if (!allowPhotoAttempt(getClientIP(request))) {
      return NextResponse.json({ error: 'Too many tries. Please wait a few minutes and try again.' }, { status: 429 });
    }

    const params = new URL(request.url).searchParams;
    const found = findPhotoByToken(db, params.get('token'));
    const photoId = Number(params.get('photo'));
    const index = found.status === 'ok' ? found.photos.findIndex((p) => p.id === photoId) : -1;
    if (found.status !== 'ok' || index < 0) {
      return NextResponse.json(NOT_FOUND, { status: 404 });
    }
    const photo = found.photos[index];

    // One open handle for both the size and the bytes, so a file removed in between cannot break the response
    const filePath = photoFilePath(photo.file);
    const handle = filePath ? await open(filePath, 'r').catch(() => null) : null;
    if (!handle) {
      return NextResponse.json({ error: 'This picture is not available right now. Please try again later.' }, { status: 503 });
    }
    const { size } = await handle.stat().catch(() => ({ size: -1 }));
    if (size < 0) {
      await handle.close().catch(() => undefined);
      return NextResponse.json({ error: 'This picture is not available right now. Please try again later.' }, { status: 503 });
    }

    const extension = photo.file.split('.').pop() ?? 'jpg';
    // The picture number was checked when the sign-up was saved; keep only plain characters in the file name anyway
    const safeNumber = found.pictureNumber.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'picture';
    return new NextResponse(Readable.toWeb(handle.createReadStream()) as ReadableStream, {
      headers: {
        'Content-Type': PHOTO_CONTENT_TYPES[extension] ?? 'application/octet-stream',
        'Content-Length': String(size),
        'Content-Disposition': `attachment; filename="santa-photo-${safeNumber}-${index + 1}.${extension}"`,
        'Cache-Control': 'private, no-store',
        'X-Robots-Tag': 'noindex',
      },
    });
  } catch (error) {
    console.error('Error sending a Pictures with Santa photo:', error);
    return NextResponse.json({ error: 'Something went wrong. Please try again later.' }, { status: 500 });
  }
}
