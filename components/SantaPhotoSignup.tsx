'use client';

import { FormEvent, useState } from 'react';
import { formatPhone } from '@/lib/phone-format';

interface FormValues {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  pictureNumber: string;
  secondEmail: string;
  /** Hidden from people; only bots fill it */
  leaveBlank: string;
}

const EMPTY: FormValues = { firstName: '', lastName: '', email: '', phone: '', pictureNumber: '', secondEmail: '', leaveBlank: '' };

const FIELDS: { key: keyof FormValues; label: string; type: string; autoComplete: string; inputMode?: 'tel' | 'email'; maxLength: number; hint?: string; optional?: boolean }[] = [
  { key: 'firstName', label: 'First name', type: 'text', autoComplete: 'given-name', maxLength: 50 },
  { key: 'lastName', label: 'Last name', type: 'text', autoComplete: 'family-name', maxLength: 50 },
  { key: 'email', label: 'Email address', type: 'email', autoComplete: 'email', inputMode: 'email', maxLength: 254 },
  { key: 'phone', label: 'Phone number', type: 'tel', autoComplete: 'tel', inputMode: 'tel', maxLength: 25 },
  { key: 'pictureNumber', label: 'Picture number', type: 'text', autoComplete: 'off', maxLength: 20, hint: 'The number on your picture ticket' },
  { key: 'secondEmail', label: 'Second email (optional)', type: 'email', autoComplete: 'off', inputMode: 'email', maxLength: 254, optional: true, hint: 'For another parent or grandparent. Only one sign-up is needed per picture number. Photos go to the first email.' },
];

export default function SantaPhotoSignup() {
  const [values, setValues] = useState<FormValues>(EMPTY);
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (sending) return;
    setSending(true);
    setMessage(null);
    try {
      const res = await fetch('/api/santa-photos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(values),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setMessage({ type: 'error', text: data.error || 'Something went wrong. Please try again.' });
        return;
      }
      // Ready for the next person in line
      setValues(EMPTY);
      setMessage({ type: 'success', text: "You're on Santa's list! 🎄 Thank you, and see you at the workshop!" });
    } catch {
      setMessage({ type: 'error', text: 'Something went wrong. Please check your connection and try again.' });
    } finally {
      setSending(false);
    }
  };

  return (
    <div>
      <div className="mb-4 text-center">
        <p className="text-3xl" aria-hidden="true">🎄 🎅 🎁</p>
        <h1 className="sp-display sp-title sp-glow-text mt-1 text-3xl font-bold">Pictures with Santa</h1>
        <p className="sp-muted mt-2 text-sm">
          Sign up below so we can send you your picture. Ho ho ho!
        </p>
      </div>

      <form onSubmit={submit} className="grid gap-3.5" aria-label="Pictures with Santa sign-up">
        {FIELDS.map((field) => (
          <div key={field.key}>
            <label htmlFor={`santa-photo-${field.key}`} className="sp-soft text-sm font-semibold">
              {field.label}
            </label>
            <input
              id={`santa-photo-${field.key}`}
              name={field.key}
              type={field.type}
              inputMode={field.inputMode}
              autoComplete={field.autoComplete}
              maxLength={field.maxLength}
              required={!field.optional}
              aria-describedby={field.hint ? `santa-photo-${field.key}-hint` : undefined}
              value={values[field.key]}
              onChange={(e) => {
                const next = field.key === 'phone' ? formatPhone(e.target.value) : e.target.value;
                setValues((current) => ({ ...current, [field.key]: next }));
              }}
              className="sp-input mt-1.5 w-full rounded-xl px-3 py-2.5 text-base"
            />
            {field.hint && <p id={`santa-photo-${field.key}-hint`} className="sp-muted mt-1 text-xs">{field.hint}</p>}
          </div>
        ))}

        <input
          type="text"
          name="leaveBlank"
          value={values.leaveBlank}
          onChange={(e) => setValues((current) => ({ ...current, leaveBlank: e.target.value }))}
          tabIndex={-1}
          autoComplete="off"
          aria-hidden="true"
          className="absolute -left-[9999px] h-px w-px opacity-0"
        />

        <button
          type="submit"
          disabled={sending}
          className="sp-btn-accent mt-1 min-h-12 w-full rounded-xl px-4 py-3 text-base font-bold transition active:scale-[0.98] disabled:opacity-60"
        >
          {sending ? 'Sending to the North Pole…' : '🎅 Add me to Santa’s list'}
        </button>
      </form>

      <div aria-live="polite" className="mt-3">
        {message && (
          <p
            role={message.type === 'error' ? 'alert' : 'status'}
            className={`sp-row px-3 py-2.5 text-center text-sm font-semibold ${message.type === 'success' ? 'sp-soft' : 'sp-highlight'}`}
          >
            {message.text}
          </p>
        )}
      </div>
    </div>
  );
}
