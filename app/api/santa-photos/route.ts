// API Route: Pictures with Santa sign-up (public form)

import { NextRequest, NextResponse, after } from 'next/server';
import db from '@/lib/database';
import { sendSantaPhotoReceipt } from '@/lib/email-service';
import { DownloadTooLargeError, readBodyLimited } from '@/lib/limited-download';
import { getClientIP } from '@/lib/rate-limit';
import {
  addSignup,
  countRecentSignups,
  setEmailStatus,
  SIGNUPS_PER_IP_PER_HOUR,
  validateSignup,
} from '@/lib/santa-photos';
import { getSetting } from '@/lib/settings';

/** Far more than the six short fields need */
const MAX_BODY_BYTES = 16 * 1024;

export async function POST(request: NextRequest) {
  try {
    const ip = getClientIP(request);

    let body: unknown;
    try {
      const raw = await readBodyLimited(new Response(request.body, { headers: request.headers }), MAX_BODY_BYTES);
      body = JSON.parse(raw.toString('utf8'));
    } catch (error) {
      if (error instanceof DownloadTooLargeError) {
        return NextResponse.json({ error: 'That is too much to send.' }, { status: 413 });
      }
      return NextResponse.json({ error: 'Invalid request.' }, { status: 400 });
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return NextResponse.json({ error: 'Invalid request.' }, { status: 400 });
    }

    // A field people never see. A bot that fills everything gets the usual answer, and nothing is saved or sent.
    if ((body as { leaveBlank?: unknown }).leaveBlank) {
      return NextResponse.json({ success: true });
    }

    const result = validateSignup(body);
    if (!result.ok) {
      return NextResponse.json({ error: result.errors.join('. ') + '.', details: result.errors }, { status: 400 });
    }

    // Count and insert with no await between them (better-sqlite3 is synchronous), so requests sent
    // in parallel cannot all pass the limit before the first row is saved
    if (countRecentSignups(db, ip) >= SIGNUPS_PER_IP_PER_HOUR) {
      return NextResponse.json(
        { error: "That's a lot of sign-ups from one place! Please wait a little while and try again. 🎄" },
        { status: 429 }
      );
    }
    const { id, sendEmail } = addSignup(db, result.value, ip);

    // The receipt goes out after the answer is sent, so the visitor is not kept waiting on the mail server.
    // A failed email never loses the sign-up: it is flagged for the admin instead.
    if (sendEmail) {
      const { email, pictureNumber } = result.value;
      const siteName = getSetting('site_name') ?? '';
      after(async () => {
        const { sent, messageId } = await sendSantaPhotoReceipt({ email, pictureNumber, siteName })
          .catch(() => ({ sent: false, messageId: null }));
        setEmailStatus(db, id, sent ? 'sent' : 'failed', messageId);
      });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Error saving Pictures with Santa sign-up:', error);
    return NextResponse.json({ error: 'Something went wrong. Please try again.' }, { status: 500 });
  }
}
