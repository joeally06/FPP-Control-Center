// API Route: download a Pictures with Santa photo (public, by the private link in the email)
//   GET ?token=...&photo=ID            streams that photo's original file as a download (the photo must belong to the link's sign-up)
//   GET ?token=...&photo=ID&size=thumb a small preview picture of it, shown on the download page

import { NextRequest, NextResponse } from 'next/server';
import { open } from 'fs/promises';
import { Readable } from 'stream';
import db from '@/lib/database';
import { getClientIP } from '@/lib/rate-limit';
import { allowPhotoAttempt, findPhotoByToken, makePhotoThumbnail, markPhotoDownloaded, PHOTO_CONTENT_TYPES, PHOTO_LINK_MESSAGES, photoFilePath } from '@/lib/santa-photos';

const NOT_AVAILABLE = { error: 'This picture is not available right now. Please try again later.' };

/** The file's path, or null when the photo folder is not there (the disk is not mounted): "not available", not a server error */
function pathOrNull(file: string): string | null {
  try {
    return photoFilePath(file);
  } catch {
    return null;
  }
}

export async function GET(request: NextRequest) {
  try {
    const params = new URL(request.url).searchParams;
    const wantsThumb = params.get('size') === 'thumb';
    // Previews have an allowance of their own, so a page with ten of them does not use up the downloads
    if (!allowPhotoAttempt(wantsThumb ? `thumb:${getClientIP(request)}` : getClientIP(request))) {
      return NextResponse.json({ error: 'Too many tries. Please wait a few minutes and try again.' }, { status: 429 });
    }

    const found = findPhotoByToken(db, params.get('token'));
    if (found.status !== 'ok') {
      // Say what happened to the link (expired, pictures deleted, replaced); only a link we never made is "not valid"
      return NextResponse.json({ error: PHOTO_LINK_MESSAGES[found.status] }, { status: found.status === 'invalid' ? 404 : 410 });
    }
    const photoId = Number(params.get('photo'));
    const index = found.photos.findIndex((p) => p.id === photoId);
    if (index < 0) {
      return NextResponse.json({ error: PHOTO_LINK_MESSAGES.invalid }, { status: 404 });
    }
    const photo = found.photos[index];

    if (wantsThumb) {
      const thumbPath = pathOrNull(photo.file);
      const thumb = thumbPath ? await makePhotoThumbnail(thumbPath).catch(() => null) : null;
      if (!thumb) return NextResponse.json(NOT_AVAILABLE, { status: 503 });
      return new NextResponse(new Uint8Array(thumb), {
        headers: {
          'Content-Type': 'image/jpeg',
          'Content-Length': String(thumb.length),
          'Cache-Control': 'private, no-store',
          'X-Robots-Tag': 'noindex',
        },
      });
    }

    // One open handle for both the size and the bytes, so a file removed in between cannot break the response
    const filePath = pathOrNull(photo.file);
    const handle = filePath ? await open(filePath, 'r').catch(() => null) : null;
    if (!handle) {
      return NextResponse.json(NOT_AVAILABLE, { status: 503 });
    }
    const { size } = await handle.stat().catch(() => ({ size: -1 }));
    if (size < 0) {
      await handle.close().catch(() => undefined);
      return NextResponse.json(NOT_AVAILABLE, { status: 503 });
    }

    const extension = photo.file.split('.').pop() ?? 'jpg';
    // The picture number was checked when the sign-up was saved; keep only plain characters in the file name anyway
    const safeNumber = found.pictureNumber.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'picture';
    // Counted once the whole file has been read out, so a cancelled download does not count. A HEAD request only
    // looks (link checkers send them).
    const file = handle.createReadStream();
    if (request.method !== 'HEAD') file.once('end', () => markPhotoDownloaded(db, photo.id));
    return new NextResponse(Readable.toWeb(file) as ReadableStream, {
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
