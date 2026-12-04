import type { Metadata } from 'next';
import Link from 'next/link';
import db from '@/lib/database';
import { findPhotoByToken } from '@/lib/santa-photos';

export const metadata: Metadata = {
  title: 'Your picture with Santa',
  robots: { index: false, follow: false },
};

// Opened from the "your picture is ready" email. This page only shows the picture number; the file is
// sent by /api/santa-photos/download when the button is pressed, so mail scanners that pre-fetch links
// don't download it.
export default async function SantaPhotoDownloadPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { token } = await searchParams;
  const found = findPhotoByToken(db, token);

  return (
    <div className="flex flex-1 items-center justify-center bg-linear-to-b from-[#1a472a] to-[#0f2a19] p-4">
      <div className="w-full max-w-lg overflow-hidden rounded-2xl border-4 border-red-600 bg-white text-center shadow-2xl">
        <div className="border-b-4 border-yellow-400 bg-linear-to-r from-red-600 to-green-600 p-6 text-white">
          <h1 className="text-3xl font-bold" style={{ fontFamily: 'cursive' }}>🎅 Pictures with Santa</h1>
        </div>

        <div className="space-y-5 p-8 text-gray-800">
          {found.status === 'ok' ? (
            <>
              <p className="text-xl font-semibold text-green-700">Your picture is ready! ✨</p>
              <p>
                Picture number<br />
                <strong className="text-3xl text-green-800">{found.pictureNumber}</strong>
              </p>
              <a
                href={`/api/santa-photos/download?token=${encodeURIComponent(typeof token === 'string' ? token : '')}`}
                className="inline-block rounded-full bg-linear-to-r from-red-600 to-green-600 px-8 py-4 text-xl font-bold text-white shadow-lg transition hover:shadow-xl"
              >
                🎁 Download my picture
              </a>
              <p className="text-sm text-gray-600">It is the full-size picture, good for printing.</p>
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
