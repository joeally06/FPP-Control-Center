// API Route: Pictures with Santa sign-up (public form)

import { NextRequest, NextResponse, after } from 'next/server';
import db from '@/lib/database';
import { sendSantaPhotoReceipt } from '@/lib/email-service';
import { getClientIP } from '@/lib/rate-limit';
import {
  addSignup,
  countRecentSignups,
  setEmailStatus,
  SIGNUPS_PER_IP_PER_HOUR,
  validateSignup,
} from '@/lib/santa-photos';
import { getSetting } from '@/lib/settings';

export async function POST(request: NextRequest) {
  try {
    const ip = getClientIP(request);

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid request.' }, { status: 400 });
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return NextResponse.json({ error: 'Invalid request.' }, { status: 400 });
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
