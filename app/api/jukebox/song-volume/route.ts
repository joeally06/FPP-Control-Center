import { NextRequest, NextResponse } from 'next/server';
import { requireAdminWithRateLimit } from '@/lib/auth-helpers';
import { toErrorMessage } from '@/lib/api-errors';
import db from '@/lib/database';
import { MAX_SONG_NAME_LENGTH, normalizeSongVolume, saveSongVolume, type VolumePlayerState } from '@/lib/song-volume';

/**
 * PUT /api/jukebox/song-volume
 * Set the volume FPP plays one song at: { sequence, volume } (volume null = use the normal volume).
 * When that song is playing right now, FPP's volume changes immediately so the admin can hear it. ADMIN ONLY.
 */
export async function PUT(request: NextRequest) {
  try {
    await requireAdminWithRateLimit(request);
  } catch (error) {
    return NextResponse.json({ error: toErrorMessage(error, 'Unauthorized') }, { status: 401 });
  }

  try {
    const body = await request.json().catch(() => null);
    const sequence = typeof body?.sequence === 'string' ? body.sequence.trim() : '';
    if (!sequence || sequence.length > MAX_SONG_NAME_LENGTH) {
      return NextResponse.json({ error: 'Invalid song name' }, { status: 400 });
    }

    let volume: number | null;
    try {
      volume = normalizeSongVolume(body?.volume);
    } catch (error) {
      return NextResponse.json({ error: toErrorMessage(error, 'Invalid volume') }, { status: 400 });
    }

    const state = db.prepare('SELECT status, current_sequence, volume, last_updated FROM fpp_state WHERE id = 1').get() as VolumePlayerState | undefined;
    const result = await saveSongVolume(db, sequence, volume, state);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: 409 });

    return NextResponse.json({ success: true, volume, appliedNow: result.appliedNow, normalVolume: result.normalVolume });
  } catch (error) {
    console.error('Error in PUT /api/jukebox/song-volume:', error);
    return NextResponse.json({ error: 'Failed to save the song volume' }, { status: 500 });
  }
}
