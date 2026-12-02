/**
 * Shapes a US phone number as the visitor types it: (555) 123-4567.
 * A number starting with + or longer than 10 digits is international, so it is left as typed.
 * The closing bracket and dash only appear once there is a digit after them, so Backspace never gets stuck on them.
 */
export function formatPhone(input: string): string {
  if (input.trim().startsWith('+')) return input;
  const digits = input.replace(/\D/g, '');
  if (digits.length > 10) return input;
  if (digits.length === 0) return '';
  if (digits.length <= 3) return `(${digits}`;
  if (digits.length <= 6) return `(${digits.slice(0, 3)}) ${digits.slice(3)}`;
  return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
}
