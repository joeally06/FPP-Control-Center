import type { Metadata } from 'next';
import Link from 'next/link';
import db from '@/lib/database';
import { findPhotoByToken, markPhotoPageOpened, PHOTO_LINK_MESSAGES } from '@/lib/santa-photos';
import ThemedJukeboxWrapper from '@/components/ThemedJukeboxWrapper';

export const metadata: Metadata = {
  title: 'Your pictures with Santa',
  robots: { index: false, follow: false },
};

// Opened from the "your pictures are ready" email. This page only shows the picture number and a button for
// each photo; a file is sent by /api/santa-photos/download when its button is pressed, so mail scanners that
// pre-fetch links don't download anything. Styled like /santa-photos (the season's theme and the sp-* classes).
// A link that no longer works says why (expired, pictures deleted, replaced by a newer link).
export default async function SantaPhotoDownloadPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { token } = await searchParams;
  const found = findPhotoByToken(db, token);
  if (found.status === 'ok') markPhotoPageOpened(db, token); // shown to the admin
  const safeToken = encodeURIComponent(typeof token === 'string' ? token : '');

  return (
    <ThemedJukeboxWrapper>
      <div className="flex min-h-screen items-center justify-center p-4 py-8">
        <div className="sp-panel w-full max-w-md">
          <div className="mb-4 text-center">
            <p className="text-3xl" aria-hidden="true">🎄 🎅 🎁</p>
            <h1 className="sp-display sp-title sp-glow-text mt-1 text-3xl font-bold">Pictures with Santa</h1>
            {found.status === 'ok' && (
              <p className="sp-muted mt-2 text-sm">
                {found.photos.length === 1 ? 'Your picture is ready!' : 'Your pictures are ready!'} Ho ho ho!
              </p>
            )}
          </div>

          {found.status === 'ok' ? (
            <>
              <div className="sp-row mb-3.5 px-3 py-3 text-center">
                <p className="sp-muted text-xs font-semibold uppercase tracking-wider">Picture number</p>
                <p className="sp-display sp-title mt-0.5 text-3xl font-bold">{found.pictureNumber}</p>
              </div>

              <ul className="grid gap-3.5">
                {found.photos.map((photo, index) => (
                  <li key={photo.id} className="sp-row p-3">
                    {/* eslint-disable-next-line @next/next/no-img-element -- a preview made by our own download route, not an optimizable static image */}
                    <img
                      src={`/api/santa-photos/download?token=${safeToken}&photo=${photo.id}&size=thumb`}
                      alt={`Picture ${index + 1} of ${found.photos.length}`}
                      loading="lazy"
                      className="sp-art mx-auto max-h-64 max-w-full"
                    />
                    <a
                      href={`/api/santa-photos/download?token=${safeToken}&photo=${photo.id}`}
                      className="sp-btn-accent mt-3 flex min-h-12 w-full items-center justify-center rounded-xl px-4 py-3 text-center text-base font-bold transition active:scale-[0.98]"
                    >
                      🎁 {found.photos.length === 1 ? 'Download my picture' : `Download picture ${index + 1}`}
                    </a>
                  </li>
                ))}
              </ul>

              <p className="sp-muted mt-3 text-center text-xs">These are the full-size pictures, good for printing.</p>
            </>
          ) : (
            <p role="alert" className="sp-row sp-highlight px-3 py-2.5 text-center text-sm font-semibold">
              {PHOTO_LINK_MESSAGES[found.status]}
            </p>
          )}

          <p className="mt-4 text-center text-sm">
            <Link href="/jukebox" className="sp-soft underline">Back to the light show</Link>
          </p>
        </div>
      </div>
    </ThemedJukeboxWrapper>
  );
}
