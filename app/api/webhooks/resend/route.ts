// API Route: Resend delivery reports (public; only requests signed with RESEND_WEBHOOK_SECRET change anything)

import { NextRequest, NextResponse } from 'next/server';
import db from '@/lib/database';
import { DownloadTooLargeError, readBodyLimited } from '@/lib/limited-download';
import { applyEmailEvent, verifyResendSignature } from '@/lib/resend-webhook';

const MAX_BODY_BYTES = 64 * 1024;

export async function POST(request: NextRequest) {
  const secret = process.env.RESEND_WEBHOOK_SECRET;
  if (!secret) {
    return NextResponse.json({ error: 'Webhook is not set up' }, { status: 503 });
  }
  try {
    // Counted in bytes while it is read, so an oversized body is dropped instead of sitting in memory
    const body = (await readBodyLimited(new Response(request.body, { headers: request.headers }), MAX_BODY_BYTES)).toString('utf8');
    if (!verifyResendSignature(body, request.headers, secret)) {
      return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
    }
    let event: unknown;
    try {
      event = JSON.parse(body);
    } catch {
      return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    }
    // Reports about other emails (Santa letters, alerts) match nothing and are simply acknowledged
    applyEmailEvent(db, event);
    return NextResponse.json({ received: true });
  } catch (error) {
    if (error instanceof DownloadTooLargeError) {
      return NextResponse.json({ error: 'Too large' }, { status: 413 });
    }
    console.error('Error handling a Resend webhook:', error);
    // Not 200, so Resend tries again later
    return NextResponse.json({ error: 'Failed to record the event' }, { status: 500 });
  }
}
