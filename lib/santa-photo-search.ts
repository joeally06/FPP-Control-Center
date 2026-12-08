// The admin's search box for Pictures with Santa sign-ups (used in the browser)

export interface SearchableSignup {
  first_name: string;
  last_name: string;
  email: string;
  second_email?: string | null;
  phone: string;
  picture_number: string;
}

/**
 * Every word typed must be somewhere in the picture number, name or an email (any case). A phone number can be
 * typed with or without its brackets and dashes.
 */
export function matchesSignup(signup: SearchableSignup, query: string): boolean {
  const typed = query.trim().toLowerCase();
  if (!typed) return true;
  const digits = typed.replace(/[^0-9]/g, '');
  if (digits.length >= 3 && /^[0-9 ()+.-]+$/.test(typed) && signup.phone.replace(/[^0-9]/g, '').includes(digits)) return true;
  const text = [signup.picture_number, signup.first_name, signup.last_name, signup.email, signup.second_email ?? '', signup.phone]
    .join(' ')
    .toLowerCase();
  return typed.split(/ +/).every((word) => text.includes(word));
}
