'use client';

import { useCallback, useEffect, useState } from 'react';
import { useSession } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import AdminLayout from '@/components/AdminLayout';
import { useConfirm, useNotify } from '@/components/admin/AdminFeedback';
import { formatDateTime, parseDbTimestamp } from '@/lib/time-utils';
import { AdminH1, AdminText } from '@/components/admin/Typography';
import { badge, button, card, dangerButton, eyebrow, insetBox, smallButton, tabClass } from '@/components/admin/ui-classes';

interface Signup {
  id: number;
  first_name: string;
  last_name: string;
  email: string;
  phone: string;
  picture_number: string;
  created_at: string;
  email_status: 'pending' | 'sent' | 'failed' | 'skipped' | null;
  archived_at: string | null;
}

type View = 'active' | 'archived';

/** The receipt email's state; sign-ups saved before receipts existed have none */
function EmailBadge({ status }: { status: Signup['email_status'] }) {
  if (status === 'sent') return <span className={badge.ok}>sent</span>;
  if (status === 'pending') return <span className={badge.info}>sending</span>;
  if (status === 'failed') return <span className={badge.danger}>not sent</span>;
  if (status === 'skipped') return <span className={badge.warn}>daily limit</span>;
  return <span className="text-xs text-adm-faint">—</span>;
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

  const load = useCallback(async (which: View) => {
    try {
      const response = await fetch(`/api/admin/santa-photos?view=${which}`);
      if (response.ok) {
        const rows: Signup[] = await response.json();
        // A send takes seconds; one still pending after a few minutes was cut off (for example by a restart)
        const now = Date.now();
        setSignups(rows.map((row) =>
          row.email_status === 'pending' && now - (parseDbTimestamp(row.created_at)?.toMillis() ?? 0) > 5 * 60 * 1000
            ? { ...row, email_status: 'failed' as const }
            : row
        ));
      } else {
        notify('error', 'Could not load the sign-ups');
      }
    } catch (error) {
      console.error('Error loading sign-ups:', error);
      notify('error', 'Could not load the sign-ups');
    } finally {
      setLoading(false);
    }
  }, [notify]);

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
  }, [status, session, router, load, view]);

  const patch = async (body: object, failure: string): Promise<{ archived?: number } | null> => {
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

  const actionButton = (signup: Signup) =>
    view === 'active' ? (
      <button onClick={() => archiveOne(signup, true)} disabled={working} className={smallButton}>
        Archive
      </button>
    ) : (
      <button onClick={() => archiveOne(signup, false)} disabled={working} className={smallButton}>
        Restore
      </button>
    );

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
              onClick={() => { if (key !== view) { setLoading(true); setView(key); } }}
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
          </div>
          <div className="flex flex-wrap gap-2">
            <button onClick={() => load(view)} className={button}>
              Refresh
            </button>
            {/* A plain link: the browser sends the sign-in cookie and downloads the file for the tab on screen */}
            <a href={`/api/admin/santa-photos?view=${view}&format=csv`} download className={button}>
              Export CSV
            </a>
            {view === 'active' && signups.length > 0 && (
              <button onClick={archiveAll} disabled={working} className={dangerButton}>
                Archive all
              </button>
            )}
          </div>
        </div>

        <div className="overflow-hidden rounded-2xl border border-adm-line bg-adm-surface">
          {signups.length > 0 ? (
            <>
              {/* Phones: one card per sign-up */}
              <ul className="divide-y divide-adm-line md:hidden">
                {signups.map((s) => (
                  <li key={s.id} className="flex items-start gap-3 p-4">
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-semibold text-adm-text">
                        {s.first_name} {s.last_name}
                      </p>
                      <p className="mt-0.5 break-all text-xs text-adm-muted">{s.email}</p>
                      <p className="text-xs text-adm-muted">{s.phone}</p>
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        <EmailBadge status={s.email_status} />
                        <span className="text-xs text-adm-faint">
                          Picture {s.picture_number} · {formatDateTime(s.created_at, 'medium')}
                        </span>
                      </div>
                    </div>
                    {actionButton(s)}
                  </li>
                ))}
              </ul>

              {/* Wider screens: table */}
              <div className="hidden overflow-x-auto md:block">
                <table className="w-full">
                  <thead className="border-b border-adm-line bg-adm-side">
                    <tr>
                      {['Picture #', 'First name', 'Last name', 'Email', 'Phone', 'Receipt email', 'Signed up', 'Actions'].map((heading) => (
                        <th key={heading} scope="col" className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-[0.06em] text-adm-muted">
                          {heading}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-adm-line">
                    {signups.map((s) => (
                      <tr key={s.id} className="transition-colors hover:bg-adm-hover">
                        <td className="px-4 py-3 font-mono text-[13px] text-adm-text">{s.picture_number}</td>
                        <td className="px-4 py-3 text-sm font-semibold text-adm-text">{s.first_name}</td>
                        <td className="px-4 py-3 text-sm font-semibold text-adm-text">{s.last_name}</td>
                        <td className="px-4 py-3 text-sm text-adm-soft">{s.email}</td>
                        <td className="px-4 py-3 text-sm text-adm-soft">{s.phone}</td>
                        <td className="px-4 py-3"><EmailBadge status={s.email_status} /></td>
                        <td className="px-4 py-3 text-sm text-adm-soft">{formatDateTime(s.created_at, 'medium')}</td>
                        <td className="px-4 py-3">{actionButton(s)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          ) : (
            <div className="p-8 text-center">
              <AdminText>{view === 'active' ? 'No one has signed up yet.' : 'Nothing has been archived.'}</AdminText>
            </div>
          )}
        </div>
      </div>
    </AdminLayout>
  );
}
