import type { Metadata } from 'next';
import Link from 'next/link';
import db from '@/lib/database';
import { findPhotoByToken } from '@/lib/santa-photos';

export const metadata: Metadata = {
  title: 'Your pictures with Santa',
  robots: { index: false, follow: false },
};

// Opened from the "your pictures are ready" email. This page only shows the picture number and a button for
// each photo; a file is sent by /api/santa-photos/download when its button is pressed, so mail scanners that
// pre-fetch links don't download anything.
export default async function SantaPhotoDownloadPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { token } = await searchParams;
  const found = findPhotoByToken(db, token);
  const safeToken = encodeURIComponent(typeof token === 'string' ? token : '');

  return (
    <div className="flex flex-1 items-center justify-center bg-linear-to-b from-[#1a472a] to-[#0f2a19] p-4">
      <div className="w-full max-w-lg overflow-hidden rounded-2xl border-4 border-red-600 bg-white text-center shadow-2xl">
        <div className="border-b-4 border-yellow-400 bg-linear-to-r from-red-600 to-green-600 p-6 text-white">
          <h1 className="text-3xl font-bold" style={{ fontFamily: 'cursive' }}>🎅 Pictures with Santa</h1>
        </div>

        <div className="space-y-5 p-8 text-gray-800">
          {found.status === 'ok' ? (
            <>
              <p className="text-xl font-semibold text-green-700">
                {found.photos.length === 1 ? 'Your picture is ready!' : 'Your pictures are ready!'} ✨
              </p>
              <p>
                Picture number<br />
                <strong className="text-3xl text-green-800">{found.pictureNumber}</strong>
              </p>
              <ul className="space-y-3">
                {found.photos.map((photo, index) => (
                  <li key={photo.id}>
                    {/* eslint-disable-next-line @next/next/no-img-element -- a preview made by our own download route, not an optimizable static image */}
                    <img
                      src={`/api/santa-photos/download?token=${safeToken}&photo=${photo.id}&size=thumb`}
                      alt={`Picture ${index + 1} of ${found.photos.length}`}
                      loading="lazy"
                      className="mx-auto mb-3 max-h-64 max-w-full rounded-lg border-2 border-yellow-400 object-contain"
                    />
                    <a
                      href={`/api/santa-photos/download?token=${safeToken}&photo=${photo.id}`}
                      className="inline-block rounded-full bg-linear-to-r from-red-600 to-green-600 px-8 py-4 text-xl font-bold text-white shadow-lg transition hover:shadow-xl"
                    >
                      🎁 {found.photos.length === 1 ? 'Download my picture' : `Download picture ${index + 1}`}
                    </a>
                  </li>
                ))}
              </ul>
              <p className="text-sm text-gray-600">These are the full-size pictures, good for printing.</p>
            </>
          ) : (
            <p className="rounded-lg border-2 border-red-500 bg-red-50 p-4 font-semibold text-red-800">
              {found.status === 'expired'
                ? 'This link has expired. Please contact us and we will send you a new one.'
                : 'This link is not valid. Please open the whole link from the email.'}
            </p>
          )}

          <p className="pt-2 text-sm">
            <Link href="/jukebox" className="text-red-700 underline">Back to the light show</Link>
          </p>
        </div>
      </div>
    </div>
  );
}
