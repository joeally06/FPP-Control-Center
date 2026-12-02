// API Route: Pictures with Santa sign-ups (admin only)
//   GET   list (?view=archived for the archive, ?format=csv to download)
//   PATCH archive or restore one sign-up ({ id, archived }), or archive all active ones ({ archiveAll: true })

import { NextRequest, NextResponse } from 'next/server';
import db from '@/lib/database';
import { requireAdminWithRateLimit } from '@/lib/auth-helpers';
import { localDateStamp } from '@/lib/analytics-time';
import { archiveAllActive, listSignups, setArchived, signupsToCsv } from '@/lib/santa-photos';

async function checkAdmin(request: NextRequest): Promise<NextResponse | null> {
  try {
    await requireAdminWithRateLimit(request);
    return null;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unauthorized';
    return NextResponse.json({ error: message }, { status: message.startsWith('Rate limit') ? 429 : 401 });
  }
}

export async function GET(request: NextRequest) {
  const denied = await checkAdmin(request);
  if (denied) return denied;

  try {
    const params = new URL(request.url).searchParams;
    const archived = params.get('view') === 'archived';
    const rows = listSignups(db, { archived });

    if (params.get('format') === 'csv') {
      return new NextResponse(signupsToCsv(rows), {
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="santa-photos${archived ? '-archived' : ''}-${localDateStamp()}.csv"`,
          'Cache-Control': 'no-store',
        },
      });
    }

    return NextResponse.json(rows, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('Error loading Pictures with Santa sign-ups:', error);
    return NextResponse.json({ error: 'Failed to load sign-ups' }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest) {
  const denied = await checkAdmin(request);
  if (denied) return denied;

  try {
    const body: unknown = await request.json().catch(() => null);
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    }
    const { id, archived, archiveAll } = body as { id?: unknown; archived?: unknown; archiveAll?: unknown };

    if (archiveAll === true) {
      return NextResponse.json({ success: true, archived: archiveAllActive(db) });
    }

    if (typeof id !== 'number' || !Number.isInteger(id) || id < 1 || typeof archived !== 'boolean') {
      return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    }
    if (!setArchived(db, id, archived)) {
      return NextResponse.json({ error: 'Sign-up not found' }, { status: 404 });
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Error updating Pictures with Santa sign-up:', error);
    return NextResponse.json({ error: 'Failed to update the sign-up' }, { status: 500 });
  }
}
