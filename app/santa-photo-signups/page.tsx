'use client';

import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react';
import { useSession } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import AdminLayout from '@/components/AdminLayout';
import { useConfirm, useNotify } from '@/components/admin/AdminFeedback';
import { formatDateTime, parseDbTimestamp } from '@/lib/time-utils';
import { matchesSignup } from '@/lib/santa-photo-search';
import { AdminH1, AdminText } from '@/components/admin/Typography';
import { badge, button, card, dangerButton, eyebrow, insetBox, sizedField, smallButton, tabClass } from '@/components/admin/ui-classes';

interface Signup {
  id: number;
  second_email?: string | null;
  same_number_count?: number;
  first_name: string;
  last_name: string;
  email: string;
  phone: string;
  picture_number: string;
  created_at: string;
  email_status: 'pending' | 'sent' | 'failed' | 'skipped' | 'delivered' | 'bounced' | null;
  email_error?: string | null;
  photo_email_error?: string | null;
  photo_opened_at?: string | null;
  downloaded_count?: number;
  last_downloaded_at?: string | null;
  archived_at: string | null;
  photo_count: number;
  photo_expires_at: string | null;
  photo_email_status: 'pending' | 'sent' | 'failed' | 'delivered' | 'bounced' | null;
  /** Worked out when the list loads (the clock can't be read while rendering) */
  photo_expired?: boolean;
}

type View = 'active' | 'archived';

/** Same as the server's PHOTO_MAX_BYTES, PHOTOS_PER_SIGNUP_MAX and PHOTO_LINK_DAYS; the server checks again */
const PHOTO_MAX_MB = 25;
const PHOTOS_PER_SIGNUP_MAX = 10;
const PHOTO_LINK_DAYS = 30;

/** The receipt email's state; sign-ups saved before receipts existed have none */
function EmailBadge({ status, error }: { status: Signup['email_status']; error?: string | null }) {
  if (status === 'delivered') return <span className={badge.ok}>delivered</span>;
  if (status === 'bounced') {
    return (
      <span className="inline-flex flex-col items-start gap-0.5">
        <span className={badge.danger}>bounced</span>
        {error && <span className="text-xs text-adm-faint">{error}</span>}
      </span>
    );
  }
  if (status === 'sent') return <span className={badge.ok}>sent</span>;
  if (status === 'pending') return <span className={badge.info}>sending</span>;
  if (status === 'failed') return <span className={badge.danger}>not sent</span>;
  if (status === 'skipped') return <span className={badge.warn}>daily limit</span>;
  return <span className="text-xs text-adm-faint">—</span>;
}

function SameNumber({ signup }: { signup: Signup }) {
  if ((signup.same_number_count ?? 1) < 2) return null;
  return <span className={badge.warn}>same number ×{signup.same_number_count}</span>;
}

/** Whether the visitor got them. Downloads are the sure sign: some mail services open links by themselves. */
function pickupText(signup: Signup): string | null {
  if (signup.downloaded_count) {
    const last = signup.last_downloaded_at ? ` · last ${formatDateTime(signup.last_downloaded_at, 'medium')}` : '';
    // Downloads are kept across a resend, so say when the newest link has not been looked at
    const unopened = signup.photo_expires_at && !signup.photo_opened_at ? ' · new link not opened' : '';
    return `Downloaded ${signup.downloaded_count} of ${signup.photo_count}${last}${unopened}`;
  }
  if (signup.photo_opened_at) return `Opened ${formatDateTime(signup.photo_opened_at, 'medium')}, nothing downloaded`;
  return signup.photo_expires_at ? 'Not opened yet' : null;
}

/** The photos and their one emailed link: none, not sent yet, being emailed, emailed (with the day the link stops working), or failed */
function PhotoBadge({ signup }: { signup: Signup }) {
  if (!signup.photo_count) return <span className="text-xs text-adm-faint">No photos</span>;
  const count = `${signup.photo_count} photo${signup.photo_count === 1 ? '' : 's'}`;
  return (
    <div className="flex flex-col items-start gap-0.5">
      {signup.photo_email_status === 'delivered' ? <span className={badge.ok}>link delivered</span>
        : signup.photo_email_status === 'bounced' ? <span className={badge.danger}>link bounced</span>
        : signup.photo_email_status === 'failed' ? <span className={badge.danger}>link not sent</span>
        : signup.photo_email_status === 'pending' ? <span className={badge.info}>sending</span>
        : signup.photo_email_status === 'sent' ? <span className={badge.ok}>link sent</span>
        : <span className={badge.warn}>link not sent yet</span>}
      {signup.photo_email_error && <span className="text-xs text-adm-faint">{signup.photo_email_error}</span>}
      {pickupText(signup) && <span className="text-xs text-adm-soft">{pickupText(signup)}</span>}
      <span className="text-xs text-adm-faint">
        {count}
        {signup.photo_expires_at && (signup.photo_expired ? ' · link expired' : ` · link works until ${formatDateTime(signup.photo_expires_at, 'medium')}`)}
      </span>
    </div>
  );
}

export default function SantaPhotoSignupsPage() {
  const notify = useNotify();
  const confirmAction = useConfirm();
  const { data: session, status } = useSession();
  const router = useRouter();
  const [signups, setSignups] = useState<Signup[]>([]);
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState<View>('active');
  const [working, setWorking] = useState(false);
  const [uploadingId, setUploadingId] = useState<number | null>(null);
  const [uploadProgress, setUploadProgress] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  const uploadTarget = useRef<number | null>(null);
  // The tab on screen now: an answer for a tab that was left while it loaded is thrown away
  const viewRef = useRef<View>('active');
  // The newest list request: an older one that finishes later must not replace its rows or end the loading state
  const latestRequest = useRef(0);
  // The Archived tab can show one year (null = all years); like the tab, an answer for a year that was left is thrown away
  const [year, setYear] = useState<number | null>(null);
  // The sign-up being corrected, with the fields as typed
  // Narrows the rows shown; the counts and the buttons above keep acting on the whole list
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState<{ id: number; firstName: string; lastName: string; email: string; phone: string; pictureNumber: string; secondEmail: string; hadPhotos: boolean; oldEmail: string } | null>(null);
  const [years, setYears] = useState<number[]>([]);
  const yearRef = useRef<number | null>(null);
  // Which "erase a year" attempt is current. Leaving the page, the tab or the year ends it: the question is asked in a
  // dialog that lives outside this page, so a late answer must not open it, or send the erase, for something no longer on screen.
  const eraseRun = useRef(0);
  useEffect(() => {
    const run = eraseRun;
    return () => { run.current += 1; };
  }, []);

  // The years that have archived sign-ups, for the year picker; a picked year with nobody left in it goes back to all years
  const yearsRequest = useRef(0);
  const loadYears = useCallback(async () => {
    const mine = ++yearsRequest.current;
    try {
      const response = await fetch('/api/admin/santa-photos?years=1');
      if (!response.ok) return;
      const data: { years: number[] } = await response.json();
      // A newer look is on its way, or the Archived tab was left: this answer is out of date
      if (mine !== yearsRequest.current || viewRef.current !== 'archived') return;
      setYears(data.years);
      if (yearRef.current !== null && !data.years.includes(yearRef.current)) {
        yearRef.current = null;
        eraseRun.current += 1;
        // Not the old year's rows under "All years" while the full list loads
        setSignups([]);
        setLoading(true);
        setYear(null);
      }
    } catch {
      /* the picker keeps the years it had */
    }
  }, []);

  const load = useCallback(async (which: View, quiet = false) => {
    // A reload for a tab that has since been left must not cancel the request of the tab on screen
    if (which !== viewRef.current) return;
    const mine = ++latestRequest.current;
    const askedYear = which === 'archived' ? yearRef.current : null;
    const current = () => mine === latestRequest.current && which === viewRef.current && (which !== 'archived' || askedYear === yearRef.current);
    try {
      const response = await fetch(`/api/admin/santa-photos?view=${which}${askedYear !== null ? `&year=${askedYear}` : ''}`);
      if (response.ok) {
        const rows: Signup[] = await response.json();
        if (!current()) return;
        // A send takes seconds; one still pending after a few minutes was cut off (for example by a restart)
        const now = Date.now();
        const cutOff = (since: number) => now - since > 5 * 60 * 1000;
        setSignups(rows.map((row) => {
          const expires = parseDbTimestamp(row.photo_expires_at)?.toMillis() ?? null;
          // The link was made PHOTO_LINK_DAYS before it expires; a resend makes a new one, so count from then
          const photoSince = expires === null ? 0 : expires - PHOTO_LINK_DAYS * 24 * 60 * 60 * 1000;
          return {
            ...row,
            email_status: row.email_status === 'pending' && cutOff(parseDbTimestamp(row.created_at)?.toMillis() ?? 0) ? 'failed' as const : row.email_status,
            photo_email_status: row.photo_email_status === 'pending' && cutOff(photoSince) ? 'failed' as const : row.photo_email_status,
            photo_expired: (expires ?? Infinity) < now,
          };
        }));
      } else if (!quiet) {
        notify('error', 'Could not load the sign-ups');
      }
    } catch (error) {
      console.error('Error loading sign-ups:', error);
      if (!quiet) notify('error', 'Could not load the sign-ups');
    } finally {
      if (current()) setLoading(false);
    }
    if (which === 'archived' && !quiet) void loadYears();
  }, [notify, loadYears]);

  useEffect(() => {
    if (status === 'unauthenticated') {
      router.push('/auth/signin');
    } else if (status === 'authenticated' && session?.user?.role !== 'admin') {
      router.push('/');
    } else if (status === 'authenticated') {
      // Start after this render, not during the effect body (React flags state updates made synchronously in an effect)
      const id = setTimeout(() => load(view), 0);
      return () => clearTimeout(id);
    }
  }, [status, session, router, load, view, year]);

  // While a link is being emailed, look again every few seconds so "sending" turns into the result.
  // An interval, so one failed request does not end the polling.
  const linkPending = signups.some((s) => s.photo_email_status === 'pending');
  const polling = useRef(false);
  useEffect(() => {
    if (!linkPending) return;
    const id = setInterval(() => {
      // Not while the last look is still running, or a slow answer would be replaced before it showed
      if (polling.current) return;
      polling.current = true;
      load(viewRef.current, true).finally(() => { polling.current = false; });
    }, 4000);
    return () => clearInterval(id);
  }, [linkPending, load]);

  const patch = async (body: object, failure: string): Promise<{ archived?: number; deleted?: number; failed?: number; sent?: boolean } | null> => {
    setWorking(true);
    try {
      const response = await fetch('/api/admin/santa-photos', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        notify('error', data.error || failure);
        return null;
      }
      return data;
    } catch (error) {
      console.error(failure, error);
      notify('error', failure);
      return null;
    } finally {
      setWorking(false);
    }
  };

  const archiveOne = async (signup: Signup, archived: boolean) => {
    const done = await patch({ id: signup.id, archived }, archived ? 'Could not archive the sign-up' : 'Could not restore the sign-up');
    if (done) await load(view);
  };

  const startEdit = (signup: Signup) => {
    setEditing({
      id: signup.id,
      firstName: signup.first_name,
      lastName: signup.last_name,
      email: signup.email,
      phone: signup.phone,
      pictureNumber: signup.picture_number,
      secondEmail: signup.second_email ?? '',
      hadPhotos: signup.photo_count > 0,
      oldEmail: signup.email,
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const saveEdit = async () => {
    if (!editing || working) return;
    const { id, hadPhotos, oldEmail, ...fields } = editing;
    const done = await patch({ id, edit: fields }, 'Could not save the changes');
    if (!done) return; // the reason is already shown, and what was typed stays
    setEditing(null);
    const emailChanged = fields.email.trim().toLowerCase() !== oldEmail.toLowerCase();
    notify('success', hadPhotos && emailChanged
      ? 'Saved. The photo link already went to the old address, so use Resend link to send it to the new one.'
      : 'Saved.');
    await load(viewRef.current);
  };

  const archiveAll = async () => {
    const ok = await confirmAction({
      title: 'Archive all sign-ups?',
      text: `All ${signups.length} active sign-ups move to the Archived tab. Nothing is deleted, and you can restore them one at a time.`,
      confirmLabel: 'Archive all',
    });
    if (!ok) return;
    const done = await patch({ archiveAll: true }, 'Could not archive the sign-ups');
    if (done) {
      notify('success', `Archived ${done.archived ?? 0} sign-ups.`);
      await load(view);
    }
  };

  const choosePhoto = (signup: Signup) => {
    uploadTarget.current = signup.id;
    fileInput.current?.click();
  };

  // Several photos at once. One request per photo (a single request carrying them all would pass the server's
  // request size limit). When every photo is saved and the sign-up has had no link yet, the link is emailed once.
  const uploadPhotos = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    const id = uploadTarget.current;
    event.target.value = ''; // lets the same files be chosen again
    if (files.length === 0 || id === null) return;
    const signup = signups.find((s) => s.id === id);
    const room = PHOTOS_PER_SIGNUP_MAX - (signup?.photo_count ?? 0);
    if (files.length > room) {
      notify('error', `A sign-up can hold ${PHOTOS_PER_SIGNUP_MAX} photos, so there is room for ${Math.max(room, 0)} more. Pick fewer photos.`);
      return;
    }
    const tooBig = files.find((file) => file.size > PHOTO_MAX_MB * 1024 * 1024);
    if (tooBig) {
      notify('error', `${tooBig.name} is larger than ${PHOTO_MAX_MB} MB.`);
      return;
    }

    setUploadingId(id);
    let saved = 0;
    try {
      for (const [index, file] of files.entries()) {
        setUploadProgress(`${index + 1} of ${files.length}`);
        const form = new FormData();
        form.append('id', String(id));
        form.append('file', file);
        const response = await fetch('/api/admin/santa-photos/photo', { method: 'POST', body: form });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          notify('error', `${file.name}: ${data.error || 'could not be uploaded'}${saved > 0 ? ` (${saved} saved before this)` : ''}`);
          return;
        }
        saved += 1;
      }
      // The server decides whether this is the first link: it emails one only if the sign-up has none yet
      const result = await patch({ id, sendPhotoLink: true }, 'The photos are saved, but the link could not be sent');
      const plural = saved === 1 ? '' : 's';
      if (result?.sent) notify('success', `${saved} photo${plural} saved. The download link is being emailed.`);
      else if (result) notify('success', `${saved} photo${plural} added. The row shows the link's state; press Resend link to email it again.`);
    } catch (error) {
      console.error('Error uploading photos:', error);
      notify('error', `Could not upload the photos${saved > 0 ? ` (${saved} saved before this)` : ''}`);
    } finally {
      setUploadingId(null);
      setUploadProgress('');
      await load(viewRef.current);
    }
  };

  const resendLink = async (signup: Signup) => {
    const first = signup.photo_email_status === null;
    const done = await patch({ id: signup.id, resendPhoto: true }, 'Could not send the link');
    if (done) {
      notify('success', first ? 'The link is being emailed.' : 'A new link is being emailed. The old link no longer works.');
      await load(viewRef.current);
    }
  };

  const removePhotos = async (signup: Signup) => {
    const ok = await confirmAction({
      title: 'Remove all photos?',
      text: `The ${signup.photo_count} photo${signup.photo_count === 1 ? '' : 's'} for picture ${signup.picture_number} will be deleted and the download link stops working. The sign-up stays.`,
      confirmLabel: 'Remove photos',
    });
    if (!ok) return;
    setWorking(true);
    try {
      const response = await fetch(`/api/admin/santa-photos/photo?id=${signup.id}`, { method: 'DELETE' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) notify('error', data.error || 'Could not remove the photos');
    } catch (error) {
      console.error('Error removing photos:', error);
      notify('error', 'Could not remove the photos');
    } finally {
      // Always look again, even after a failure: some files may be gone, and the count decides what can be added
      await load(viewRef.current);
      setWorking(false);
    }
  };

  const changeYear = (value: string) => {
    const next = value === '' ? null : Number(value);
    if (next === yearRef.current) return;
    yearRef.current = next;
    eraseRun.current += 1;
    setSignups([]);
    setLoading(true);
    setYear(next);
  };

  const deleteArchivedPhotos = async () => {
    const scope = year === null ? 'archived sign-ups' : `${year} sign-ups`;
    const ok = await confirmAction({
      title: `Delete the photos of the ${scope}?`,
      text: 'The photo files are deleted from the disk and their download links stop working. The sign-ups stay in the archive. This cannot be undone.',
      confirmLabel: 'Delete photos',
    });
    if (!ok) return;
    const done = await patch({ deleteArchivedPhotos: true, ...(year === null ? {} : { year }) }, 'Could not delete the photos');
    if (done) {
      if (done.failed) {
        notify('error', `Deleted ${done.deleted ?? 0} photos, but ${done.failed} could not be deleted. Check that the photo disk is mounted and writable, then try again.`);
      } else {
        notify('success', `Deleted ${done.deleted ?? 0} photos.`);
      }
      await load(viewRef.current);
    }
  };

  // Erase one archived year for good: names, emails, phone numbers and photos. Only offered with a single year picked.
  const eraseYear = async () => {
    if (year === null || working) return;
    const chosen = year;
    const mine = ++eraseRun.current;
    const stale = () => mine !== eraseRun.current || viewRef.current !== 'archived' || yearRef.current !== chosen;
    // Locked from the first look until the end, so no Restore or upload can change the year while it is asked about
    setWorking(true);
    let reload = false;
    try {
      // The counts in the question come from the server right now, not from the list on screen, which may be a moment old
      let rows: Signup[];
      try {
        const response = await fetch(`/api/admin/santa-photos?view=archived&year=${chosen}`);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        rows = await response.json();
      } catch (error) {
        console.error('Error checking a year before erasing it:', error);
        notify('error', 'Could not check the sign-ups, so nothing was erased. Please try again.');
        return;
      }
      // The page, tab or year changed while the preview was loading: do not ask about something no longer on screen
      if (stale()) return;
      if (rows.length === 0) {
        notify('success', `There are no archived ${chosen} sign-ups left to erase.`);
        reload = true;
        return;
      }
      const photoTotal = rows.reduce((total, s) => total + s.photo_count, 0);
      const ok = await confirmAction({
        title: `Erase all ${chosen} sign-ups?`,
        text: `This permanently deletes the ${rows.length} archived sign-up${rows.length === 1 ? '' : 's'} from ${chosen} (names, emails and phone numbers) and ${photoTotal} photo${photoTotal === 1 ? '' : 's'} from the disk. Their download links stop working. This cannot be undone.`,
        confirmLabel: `Erase ${chosen} sign-ups`,
        danger: true,
      });
      if (!ok) return;
      // The page, tab or year was changed while the question was open (the dialog is shared and can outlive this page):
      // what was asked about is no longer on screen, so erase nothing, and say so instead of ending without a word
      if (stale()) {
        notify('error', 'The page changed while the question was open, so nothing was erased. Open the year again and try again.');
        return;
      }
      reload = true;
      try {
        const response = await fetch(`/api/admin/santa-photos?year=${chosen}`, { method: 'DELETE' });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          notify('error', data.error || 'Could not erase the sign-ups');
        } else if (data.failed) {
          notify('error', `Erased ${data.deleted ?? 0} sign-ups, but ${data.failed} could not be erased because their photo files could not be deleted. Check that the photo disk is mounted and writable, then try again.`);
        } else {
          notify('success', `Erased ${data.deleted ?? 0} sign-ups from ${chosen}.`);
        }
      } catch (error) {
        console.error('Error erasing a year of sign-ups:', error);
        notify('error', 'Could not erase the sign-ups');
      }
    } finally {
      // After an erase, look again; if the year is now empty the picker goes back to all years
      if (reload) await load(viewRef.current);
      setWorking(false);
    }
  };

  const actionButtons = (signup: Signup) => {
    const busy = working || uploadingId !== null;
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <button onClick={() => choosePhoto(signup)} disabled={busy || signup.photo_count >= PHOTOS_PER_SIGNUP_MAX} className={smallButton}>
          {uploadingId === signup.id ? `Uploading ${uploadProgress}…` : 'Add photos'}
        </button>
        {signup.photo_count > 0 && (
          <>
            <button onClick={() => resendLink(signup)} disabled={busy} className={smallButton}>
              {signup.photo_email_status === null ? 'Send link' : 'Resend link'}
            </button>
            <button onClick={() => removePhotos(signup)} disabled={busy} className={smallButton}>
              Remove all photos
            </button>
          </>
        )}
        <button onClick={() => startEdit(signup)} disabled={busy} className={smallButton}>
          Edit
        </button>
        <button onClick={() => archiveOne(signup, view === 'active')} disabled={busy} className={smallButton}>
          {view === 'active' ? 'Archive' : 'Restore'}
        </button>
      </div>
    );
  };

  const shown = signups.filter((s) => matchesSignup(s, search));

  if (status === 'loading' || loading) {
    return (
      <AdminLayout>
        <div className="flex h-96 items-center justify-center">
          <div role="status" className="flex flex-col items-center gap-4">
            <div className="h-10 w-10 animate-spin rounded-full border-2 border-adm-line border-t-adm-accent" aria-hidden="true"></div>
            <AdminText>Loading sign-ups...</AdminText>
          </div>
        </div>
      </AdminLayout>
    );
  }

  return (
    <AdminLayout>
      <div className="max-w-7xl mx-auto">
        <div className="mb-6">
          <AdminH1>Pictures with Santa</AdminH1>
          <AdminText>People who signed up at /santa-photos</AdminText>
        </div>

        <div role="tablist" aria-label="Sign-up lists" className="mb-4 flex gap-1 overflow-x-auto border-b border-adm-line">
          {(['active', 'archived'] as const).map((key) => (
            <button
              key={key}
              role="tab"
              aria-selected={view === key}
              onClick={() => {
                if (key !== view) {
                  viewRef.current = key;
                  yearsRequest.current += 1; // a year list asked for during an earlier visit must not land in this one
                  eraseRun.current += 1;
                  setSignups([]);
                  setLoading(true);
                  setView(key);
                }
              }}
              className={`${tabClass(view === key)} capitalize`}
            >
              {key}
            </button>
          ))}
        </div>

        <div className={`${card} mb-4 flex flex-wrap items-center justify-between gap-3`}>
          <div className={insetBox}>
            <p className={eyebrow}>{view === 'active' ? 'Active sign-ups' : 'Archived sign-ups'}</p>
            <p className="mt-1 font-mono text-2xl font-semibold text-adm-text">{signups.length}</p>
            <p className="text-xs text-adm-faint">
              {Math.round(signups.reduce((total, s) => total + 1 / (s.same_number_count ?? 1), 0))} picture numbers
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button onClick={() => load(view)} className={button}>
              Refresh
            </button>
            {view === 'archived' && years.length > 0 && (
              <label className="flex items-center gap-2 text-sm font-semibold text-adm-soft">
                Year
                <select value={year ?? ''} onChange={(e) => changeYear(e.target.value)} className={`${sizedField} w-auto`}>
                  <option value="">All years</option>
                  {years.map((y) => <option key={y} value={y}>{y}</option>)}
                </select>
              </label>
            )}
            {/* A plain link: the browser sends the sign-in cookie and downloads the file for the tab (and year) on screen */}
            <a href={`/api/admin/santa-photos?view=${view}${view === 'archived' && year !== null ? `&year=${year}` : ''}&format=csv`} download className={button}>
              Export CSV
            </a>
            {view === 'active' && signups.length > 0 && (
              <button onClick={archiveAll} disabled={working} className={dangerButton}>
                Archive all
              </button>
            )}
            {view === 'archived' && signups.some((s) => s.photo_count > 0) && (
              <button onClick={deleteArchivedPhotos} disabled={working || uploadingId !== null} className={dangerButton}>
                {year === null ? 'Delete archived photos' : `Delete ${year} photos`}
              </button>
            )}
            {view === 'archived' && year !== null && signups.length > 0 && (
              <button onClick={eraseYear} disabled={working || uploadingId !== null} className={dangerButton}>
                {`Erase ${year} sign-ups`}
              </button>
            )}
          </div>
        </div>

        {editing && signups.some((s) => s.id === editing.id) && (
          <form
            onSubmit={(e) => { e.preventDefault(); saveEdit(); }}
            className={`${card} mb-4 grid gap-3 sm:grid-cols-2`}
          >
            <p className="text-sm font-semibold text-adm-text sm:col-span-2">Edit sign-up</p>
            {([
              ['firstName', 'First name', 'text', 50],
              ['lastName', 'Last name', 'text', 50],
              ['email', 'Email', 'email', 254],
              ['phone', 'Phone', 'tel', 25],
              ['pictureNumber', 'Picture number', 'text', 20],
              ['secondEmail', 'Second email (optional)', 'email', 254],
            ] as const).map(([key, label, type, max]) => (
              <label key={key} className="flex flex-col gap-1 text-xs text-adm-muted">
                {label}
                <input
                  type={type}
                  value={editing[key]}
                  maxLength={max}
                  onChange={(e) => setEditing({ ...editing, [key]: e.target.value })}
                  className={`${sizedField} w-full`}
                />
              </label>
            ))}
            <div className="flex items-end gap-2">
              <button type="submit" disabled={working} className={button}>Save</button>
              <button type="button" onClick={() => setEditing(null)} disabled={working} className={smallButton}>Cancel</button>
            </div>
          </form>
        )}

        {signups.length > 0 && (
          <div className="mb-4 flex flex-wrap items-center gap-3">
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search picture number, name, email or phone"
              aria-label="Search sign-ups"
              className={`${sizedField} w-full sm:max-w-sm`}
            />
            {search.trim() && (
              <span role="status" className="text-xs text-adm-faint">
                Showing {shown.length} of {signups.length}
              </span>
            )}
          </div>
        )}

        {/* One file chooser for every row's Upload button */}
        <input ref={fileInput} type="file" accept="image/jpeg,image/png,image/webp" multiple onChange={uploadPhotos} className="hidden" />


        <div className="overflow-hidden rounded-2xl border border-adm-line bg-adm-surface">
          {shown.length > 0 ? (
            <>
              {/* Phones: one card per sign-up */}
              <ul className="divide-y divide-adm-line md:hidden">
                {shown.map((s) => (
                  <li key={s.id} className="flex items-start gap-3 p-4">
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-semibold text-adm-text">
                        {s.first_name} {s.last_name}
                      </p>
                      <p className="mt-0.5 break-all text-xs text-adm-muted">{s.email}</p>
                      {s.second_email && <p className="break-all text-xs text-adm-faint">2nd: {s.second_email}</p>}
                      <p className="text-xs text-adm-muted">{s.phone}</p>
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        <EmailBadge status={s.email_status} error={s.email_error} />
                        <span className="text-xs text-adm-faint">
                          Picture {s.picture_number} · {formatDateTime(s.created_at, 'medium')}
                        </span>
                        <SameNumber signup={s} />
                      </div>
                      <div className="mt-2"><PhotoBadge signup={s} /></div>
                      <div className="mt-3">{actionButtons(s)}</div>
                    </div>
                  </li>
                ))}
              </ul>

              {/* Wider screens: table */}
              <div className="hidden overflow-x-auto md:block">
                <table className="w-full">
                  <thead className="border-b border-adm-line bg-adm-side">
                    <tr>
                      {['Picture #', 'First name', 'Last name', 'Email', 'Phone', 'Receipt email', 'Signed up', 'Photo', 'Actions'].map((heading) => (
                        <th key={heading} scope="col" className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-[0.06em] text-adm-muted">
                          {heading}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-adm-line">
                    {shown.map((s) => (
                      <tr key={s.id} className="transition-colors hover:bg-adm-hover">
                        <td className="px-4 py-3 font-mono text-[13px] text-adm-text">{s.picture_number} <SameNumber signup={s} /></td>
                        <td className="px-4 py-3 text-sm font-semibold text-adm-text">{s.first_name}</td>
                        <td className="px-4 py-3 text-sm font-semibold text-adm-text">{s.last_name}</td>
                        <td className="px-4 py-3 text-sm text-adm-soft">
                          {s.email}
                          {s.second_email && <span className="block text-xs text-adm-faint">2nd: {s.second_email}</span>}
                        </td>
                        <td className="px-4 py-3 text-sm text-adm-soft">{s.phone}</td>
                        <td className="px-4 py-3"><EmailBadge status={s.email_status} error={s.email_error} /></td>
                        <td className="px-4 py-3 text-sm text-adm-soft">{formatDateTime(s.created_at, 'medium')}</td>
                        <td className="px-4 py-3"><PhotoBadge signup={s} /></td>
                        <td className="px-4 py-3">{actionButtons(s)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          ) : (
            <div className="p-8 text-center">
              <AdminText>{signups.length > 0 ? 'No sign-ups match your search.' : view === 'active' ? 'No one has signed up yet.' : 'Nothing has been archived.'}</AdminText>
            </div>
          )}
        </div>
      </div>
    </AdminLayout>
  );
}
