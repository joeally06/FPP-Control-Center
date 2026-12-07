// Email Service: everything the app sends goes through deliverMail (Resend when it is set up, else SMTP)

import { randomUUID } from 'node:crypto';
import validator from 'validator';
import { escapeHtml } from './input-sanitization';
import { debugLog } from './logging';
import { hashEmail, safeErrorSummary } from './privacy-utils';

interface EmailConfig {
  host: string;
  port: number;
  secure: boolean;
  auth: {
    user: string;
    pass: string;
  };
}

interface SantaEmailParams {
  parentEmail: string;
  childName: string;
  santaReply: string;
}

/**
 * Get email configuration from environment variables
 */
function getEmailConfig(): EmailConfig {
  return {
    host: process.env.SMTP_HOST || 'smtp.gmail.com',
    port: parseInt(process.env.SMTP_PORT || '587'),
    secure: process.env.SMTP_SECURE === 'true',
    auth: {
      user: process.env.SMTP_USER || '',
      pass: process.env.SMTP_PASS || '',
    },
  };
}

// The error code if the thrown value carries one (nodemailer and Node system errors do), else its message
function describeError(err: unknown): string {
  const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
  if (code) return String(code);
  return err instanceof Error ? err.message : String(err);
}

function isRetryableError(err: unknown) {
  // nodemailer replaces the system error code with its own: a refused or reset connection arrives as
  // ESOCKET (the original ECONNREFUSED is only in the message), a dropped one as ECONNECTION and a failed
  // lookup as EDNS. ETIMEDOUT, ESOCKET and ECONNECTION are the codes nodemailer itself calls transient.
  // Not retried: EAUTH (wrong login), EENVELOPE (bad address), ETLS and 5xx answers - waiting won't fix those.
  const retryableCodes = ['ESOCKET', 'ECONNECTION', 'EDNS', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'ECONNRESET', 'ENOTFOUND'];
  if (!err || typeof err !== 'object') return false;
  const code = 'code' in err ? err.code : undefined;
  const responseCode = 'responseCode' in err ? err.responseCode : undefined;
  const message = 'message' in err ? err.message : undefined;
  // nodemailer adds `code` to underlying errors
  if (typeof code === 'string' && retryableCodes.includes(code)) return true;
  // Some SMTP errors use responseCode for 4xx (temporary)
  if (typeof responseCode === 'number' && responseCode >= 400 && responseCode < 500) return true;
  // Fallback: treat network errors as retryable by looking for common phrases
  if (typeof message === 'string' && (message.includes('ETIMEDOUT') || message.includes('Connection timed out') || message.includes('ECONNRESET') || message.includes('connect EHOSTUNREACH'))) return true;
  return false;
}

// What sendMailWithRetries needs from the SMTP settings, the message and the transport (nodemailer's own types are not installed)
interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  auth: { user: string; pass: string };
}

interface MailMessage {
  from?: string;
  to?: string;
  subject?: string;
  text?: string;
  html?: string;
}

interface MailTransport {
  verify(): Promise<unknown>;
  sendMail(message: MailMessage): Promise<{ messageId?: string }>;
}

export async function sendMailWithRetries(config: SmtpConfig, mailOptions: MailMessage, opts: { attempts?: number; initialDelayMs?: number; factor?: number; verify?: boolean; createTransport?: () => MailTransport; } = {}) {
  const attempts = opts.attempts ?? 3;
  const initialDelayMs = opts.initialDelayMs ?? 1000;
  const factor = opts.factor ?? 2;
  const doVerify = opts.verify !== undefined ? opts.verify : true;
  const createTransport = opts.createTransport;

  let attempt = 0;
  let lastError: unknown = null;
  while (attempt < attempts) {
    attempt += 1;
    try {
      const nodemailer = await import('nodemailer');
      const transporter = (createTransport && createTransport()) || nodemailer.default.createTransport(config);
      debugLog(`[email] Attempt ${attempt} - sending email to ${hashEmail(String(mailOptions.to))}`);
      if (doVerify) await transporter.verify();
      const info = await transporter.sendMail(mailOptions);
      debugLog(`[email] Sent on attempt ${attempt} - info: ${info && info.messageId}`);
      return info;
    } catch (err) {
      lastError = err;
      if (isRetryableError(err) && attempt < attempts) {
        const delayMs = Math.floor(initialDelayMs * Math.pow(factor, attempt - 1) + Math.random() * 200);
        debugLog(`[email] Temporary error (attempt ${attempt}): ${describeError(err)}. Retrying in ${delayMs}ms`);
        await new Promise(res => setTimeout(res, delayMs));
        continue;
      }
      debugLog(`[email] Permanent error or no more retries: ${describeError(err)}`);
      throw err;
    }
  }
  throw lastError;
}

const RESEND_URL = 'https://api.resend.com/emails';

/** Resend is used only when both the key and a From address on the verified domain are set */
function getResendConfig(): { key: string; from: string } | null {
  const key = process.env.RESEND_API_KEY?.trim();
  const from = process.env.RESEND_FROM_EMAIL?.trim();
  if (key && !from) console.error('❌ RESEND_API_KEY is set but RESEND_FROM_EMAIL is not, so SMTP is used instead');
  return key && from ? { key, from } : null;
}

/** Where the admin's own alerts go (and where replies go unless EMAIL_REPLY_TO says otherwise) */
function adminAddress(): string {
  return smtpAddress() || process.env.EMAIL_REPLY_TO || '';
}

/** SMTP_USER, unless it is still the placeholder setup.sh writes */
function smtpAddress(): string {
  const user = process.env.SMTP_USER ?? '';
  return user === 'your-email@gmail.com' ? '' : user;
}

/** Whether there is a way to send email at all */
export function isEmailConfigured(): boolean {
  return getResendConfig() !== null || Boolean(process.env.SMTP_USER && process.env.SMTP_PASS);
}

interface OutgoingMail {
  fromName: string;
  to: string;
  subject: string;
  text: string;
  html?: string;
}

/**
 * Sends one email and returns Resend's id for it (null over SMTP, which reports no delivery). Throws when it
 * could not be sent. Every retry of one message carries the same Idempotency-Key, so a retry after a lost
 * answer cannot send it twice.
 */
export async function deliverMail(
  mail: OutgoingMail,
  opts: { fetchImpl?: typeof fetch; initialDelayMs?: number } = {}
): Promise<{ id: string | null }> {
  const attempts = parseInt(process.env.SMTP_RETRY_ATTEMPTS || '3', 10) || 3;
  const initialDelayMs = opts.initialDelayMs ?? parseInt(process.env.SMTP_RETRY_INITIAL_MS || '1000', 10);
  const resend = getResendConfig();

  if (!resend) {
    const config = getEmailConfig();
    if (!config.auth.user || !config.auth.pass) {
      throw new Error('Email configuration missing: set RESEND_API_KEY and RESEND_FROM_EMAIL, or SMTP_USER and SMTP_PASS');
    }
    await sendMailWithRetries(config, {
      from: `"${mail.fromName}" <${config.auth.user}>`,
      to: mail.to,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
    }, { attempts, initialDelayMs, factor: 2, verify: true });
    return { id: null };
  }

  const replyTo = process.env.EMAIL_REPLY_TO || smtpAddress();
  const body = JSON.stringify({
    from: `"${mail.fromName}" <${resend.from}>`,
    to: [mail.to],
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
    reply_to: replyTo || undefined,
  });
  const idempotencyKey = randomUUID();
  const send = opts.fetchImpl ?? fetch;

  for (let attempt = 1; ; attempt += 1) {
    let failure: Error;
    let temporary = true;
    try {
      const response = await send(RESEND_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${resend.key}`, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
        body,
        signal: AbortSignal.timeout(15000),
      });
      const data = (await response.json().catch(() => null)) as { id?: unknown; name?: unknown } | null;
      if (response.ok) return { id: typeof data?.id === 'string' ? data.id : null };
      // 409: an earlier try with this key is still being handled
      temporary = response.status === 409 || response.status === 429 || response.status >= 500;
      failure = new Error(`Resend answered ${response.status}${typeof data?.name === 'string' ? ` (${data.name})` : ''}`);
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
    }
    if (!temporary || attempt >= attempts) throw failure;
    await new Promise((done) => setTimeout(done, initialDelayMs * Math.pow(2, attempt - 1)));
  }
}

/**
 * Create festive HTML email template for Santa's reply
 * ✅ SECURITY: Escapes all dynamic content to prevent XSS
 */
function createSantaEmailHTML(childName: string, santaReply: string): string {
  // ✅ SECURITY: Escape HTML in dynamic content
  const safeName = escapeHtml(childName);
  const safeReply = escapeHtml(santaReply).replace(/\n/g, '<br>');
  
  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https:; style-src 'unsafe-inline';">
  <style>
    body {
      margin: 0;
      padding: 0;
      font-family: 'Georgia', 'Times New Roman', serif;
      background: linear-gradient(to bottom, #1a472a 0%, #2d5a3d 100%);
    }
    .container {
      max-width: 600px;
      margin: 40px auto;
      background: #ffffff;
      border-radius: 15px;
      overflow: hidden;
      box-shadow: 0 10px 40px rgba(0, 0, 0, 0.3);
      border: 5px solid #c41e3a;
    }
    .header {
      background: linear-gradient(135deg, #c41e3a 0%, #8b1428 100%);
      padding: 30px;
      text-align: center;
      border-bottom: 3px solid gold;
    }
    .header h1 {
      margin: 0;
      color: #ffffff;
      font-size: 36px;
      text-shadow: 2px 2px 4px rgba(0, 0, 0, 0.3);
      font-family: 'Brush Script MT', cursive;
    }
    .north-pole {
      color: #ffd700;
      font-size: 14px;
      margin-top: 5px;
      font-style: italic;
    }
    .snowflake {
      display: inline-block;
      font-size: 24px;
      margin: 0 10px;
    }
    .content {
      padding: 40px;
      background: linear-gradient(to bottom, #ffffff 0%, #f9f9f9 100%);
    }
    .letter {
      background: #ffffff;
      padding: 30px;
      border-left: 4px solid #c41e3a;
      border-radius: 8px;
      line-height: 1.8;
      font-size: 16px;
      color: #333333;
      white-space: pre-wrap;
      box-shadow: 0 2px 10px rgba(0, 0, 0, 0.05);
    }
    .footer {
      background: linear-gradient(135deg, #1a472a 0%, #2d5a3d 100%);
      padding: 20px;
      text-align: center;
      color: #ffffff;
      font-size: 12px;
    }
    .divider {
      height: 3px;
      background: linear-gradient(to right, #c41e3a, gold, #2d5a3d);
      margin: 20px 0;
    }
    .ornament {
      display: inline-block;
      width: 12px;
      height: 12px;
      background: #c41e3a;
      border-radius: 50%;
      margin: 0 5px;
      box-shadow: 0 2px 4px rgba(0, 0, 0, 0.2);
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <span class="snowflake">❄️</span>
      <h1>🎅 Letter from Santa 🎅</h1>
      <span class="snowflake">❄️</span>
      <p class="north-pole">The North Pole Workshop</p>
    </div>
    
    <div class="content">
      <p style="text-align: center; color: #c41e3a; font-size: 18px; margin-bottom: 20px;">
        <strong>Special Delivery for ${safeName}'s Family! 🎄</strong>
      </p>
      
      <div class="divider"></div>
      
      <div class="letter">${safeReply}</div>
      
      <div class="divider"></div>
      
      <p style="text-align: center; color: #666; font-size: 14px; margin-top: 30px;">
        <span class="ornament"></span>
        <span class="ornament" style="background: gold;"></span>
        <span class="ornament" style="background: #2d5a3d;"></span>
        <br><br>
        🎁 Keep the magic alive! 🎁
      </p>
    </div>
    
    <div class="footer">
      <p>This letter was magically delivered from Santa's Workshop at the North Pole 🎅</p>
      <p style="margin-top: 10px; font-size: 10px; opacity: 0.8;">
        Ho Ho Ho! Merry Christmas! 🎄✨
      </p>
    </div>
  </div>
</body>
</html>
  `;
}

/**
 * Sanitize email header values to prevent injection attacks
 * SECURITY: Removes newlines, angle brackets, and URL encoding characters
 * 
 * @param input - Raw header value
 * @returns Sanitized header value safe for email headers
 */
function sanitizeEmailHeader(input: string): string {
  return input
    .replace(/[\r\n]/g, '') // Remove newlines (header injection)
    .replace(/[<>]/g, '')    // Remove angle brackets (email injection)
    .replace(/%/g, '')        // Remove URL encoding chars
    .replace(/\\/g, '')       // Remove backslashes
    .trim()
    .substring(0, 200);       // Limit length
}

/**
 * Send Santa's reply email to parent
 * ✅ SECURITY: Validates and sanitizes all email inputs
 */
export async function sendSantaReply(params: SantaEmailParams): Promise<boolean> {
  try {
    console.log('📧 Email service: Starting to send email to', hashEmail(params.parentEmail));
    
    // SECURITY: Sanitize all email header inputs
    const sanitizedEmail = sanitizeEmailHeader(params.parentEmail);
    const sanitizedChildName = sanitizeEmailHeader(params.childName);
    
    // ✅ SECURITY: Validate email address after sanitization
    if (!validator.isEmail(sanitizedEmail)) {
      console.error('❌ Invalid email address:', hashEmail(params.parentEmail));
      throw new Error('Invalid email address');
    }
    
    // ✅ SECURITY: Additional validation - no suspicious patterns
    if (/[<>{}[\]\\]/.test(sanitizedEmail)) {
      console.error('❌ Email contains invalid characters');
      throw new Error('Email contains invalid characters');
    }
    
    await deliverMail({
      fromName: 'Santa Claus 🎅',
      to: sanitizedEmail, // Use sanitized email
      subject: `🎄 A Special Letter from Santa for ${sanitizedChildName}! 🎅`, // Use sanitized name
      text: params.santaReply, // Plain text fallback
      html: createSantaEmailHTML(sanitizedChildName, params.santaReply), // Use sanitized name
    });
    debugLog('✅ Santa email sent');
    return true;
  } catch (error) {
    console.error('❌ Error sending Santa email:', safeErrorSummary(error));
    return false;
  }
}

/**
 * Email asking the parent to confirm a letter to Santa.
 * ✅ SECURITY: fixed wording only — nothing the letter's sender typed (child name, letter text)
 * goes into it, so the public form cannot deliver someone else's words to a stranger.
 */
export function createConfirmationEmail(siteName: string, confirmUrl: string) {
  const name = siteName.replace(/[\r\n]/g, ' ').trim() || 'our light show';
  const safeName = escapeHtml(name);
  const safeUrl = escapeHtml(confirmUrl);

  const subject = `Please confirm your letter to Santa - ${name}`;
  const text = [
    `Someone used this email address to write a letter to Santa on the ${name} website.`,
    '',
    'If that was you, open this link within 3 days and press the button to send the letter on to Santa. His reply will come to this address:',
    confirmUrl,
    '',
    "If it wasn't you, just ignore this email. Nothing else will be sent to you.",
  ].join('\n');
  const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
</head>
<body style="margin:0;padding:24px;background:#1a472a;font-family:Georgia,'Times New Roman',serif;">
  <div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:12px;border:4px solid #c41e3a;padding:32px;color:#333333;line-height:1.6;">
    <h1 style="margin:0 0 16px;color:#c41e3a;font-size:26px;text-align:center;">🎅 Confirm your letter to Santa</h1>
    <p>Someone used this email address to write a letter to Santa on the <strong>${safeName}</strong> website.</p>
    <p>If that was you, press the button within 3 days to send the letter on to Santa. His reply will come to this address.</p>
    <p style="text-align:center;margin:28px 0;">
      <a href="${safeUrl}" style="display:inline-block;background:#c41e3a;color:#ffffff;text-decoration:none;font-weight:bold;padding:14px 28px;border-radius:999px;">Confirm my letter</a>
    </p>
    <p style="font-size:13px;color:#666666;">Button not working? Copy this link into your browser:<br>${safeUrl}</p>
    <p style="font-size:13px;color:#666666;">If it wasn't you, just ignore this email. Nothing else will be sent to you.</p>
  </div>
</body>
</html>
  `;
  return { subject, text, html };
}

/**
 * Send the confirmation email for a new Santa letter
 */
export async function sendSantaConfirmation(params: { parentEmail: string; confirmUrl: string; siteName: string }): Promise<boolean> {
  try {
    const sanitizedEmail = sanitizeEmailHeader(params.parentEmail);
    if (!validator.isEmail(sanitizedEmail)) {
      throw new Error('Invalid email address');
    }

    const { subject, text, html } = createConfirmationEmail(params.siteName, params.confirmUrl);
    await deliverMail({ fromName: 'Santa Claus 🎅', to: sanitizedEmail, subject, text, html });
    debugLog('✅ Santa confirmation email sent');
    return true;
  } catch (error) {
    console.error('❌ Error sending Santa confirmation email:', safeErrorSummary(error));
    return false;
  }
}

/**
 * Receipt for a Pictures with Santa sign-up.
 * ✅ SECURITY: fixed wording plus the picture number only (letters, digits, space, - _ #; checked when the
 * sign-up was saved) — no name or other typed text goes into it, so the public form cannot deliver
 * someone else's words to a stranger's inbox.
 */
export function createPhotoReceiptEmail(siteName: string, pictureNumber: string) {
  const name = siteName.replace(/[\r\n]/g, ' ').trim() || 'our light show';
  const safeName = escapeHtml(name);
  const safeNumber = escapeHtml(pictureNumber.replace(/[\r\n]/g, ' ').trim());

  const subject = `You're signed up for Pictures with Santa - ${name}`;
  const text = [
    `Thank you for signing up for Pictures with Santa at ${name}!`,
    '',
    `Your picture number is: ${pictureNumber.replace(/[\r\n]/g, ' ').trim()}`,
    '',
    "We'll use this email address to get in touch about your picture.",
    '',
    "If this wasn't you, just ignore this email. Nothing else will be sent to you.",
  ].join('\n');
  const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
</head>
<body style="margin:0;padding:24px;background:#1a472a;font-family:Georgia,'Times New Roman',serif;">
  <div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:12px;border:4px solid #c41e3a;padding:32px;color:#333333;line-height:1.6;">
    <h1 style="margin:0 0 16px;color:#c41e3a;font-size:26px;text-align:center;">🎅 You're on Santa's list!</h1>
    <p>Thank you for signing up for <strong>Pictures with Santa</strong> at <strong>${safeName}</strong>.</p>
    <p style="text-align:center;margin:24px 0;font-size:20px;">Your picture number<br><strong style="font-size:28px;color:#1a472a;">${safeNumber}</strong></p>
    <p>We'll use this email address to get in touch about your picture.</p>
    <p style="font-size:13px;color:#666666;">If this wasn't you, just ignore this email. Nothing else will be sent to you.</p>
  </div>
</body>
</html>
  `;
  return { subject, text, html };
}

/** messageId is Resend's id, used to match its delivery reports; null over SMTP */
export interface PhotoMailResult {
  sent: boolean;
  messageId: string | null;
}

/**
 * Send the receipt for a Pictures with Santa sign-up
 */
export async function sendSantaPhotoReceipt(params: { email: string; pictureNumber: string; siteName: string }): Promise<PhotoMailResult> {
  try {
    const sanitizedEmail = sanitizeEmailHeader(params.email);
    if (!validator.isEmail(sanitizedEmail)) {
      throw new Error('Invalid email address');
    }

    const { subject, text, html } = createPhotoReceiptEmail(params.siteName, params.pictureNumber);
    const { id } = await deliverMail({ fromName: 'Santa Claus 🎅', to: sanitizedEmail, subject, text, html });
    debugLog('✅ Santa photo receipt email sent');
    return { sent: true, messageId: id };
  } catch (error) {
    console.error('❌ Error sending Santa photo receipt email:', safeErrorSummary(error));
    return { sent: false, messageId: null };
  }
}

/**
 * "Your pictures are ready" email with the private download link.
 * ✅ SECURITY: fixed wording plus the picture number, the link and the number of days it works — no typed
 * text other than the picture number (checked when the sign-up was saved). The link is built by the server.
 */
export function createPhotoReadyEmail(siteName: string, pictureNumber: string, downloadUrl: string, days: number) {
  const name = siteName.replace(/[\r\n]/g, ' ').trim() || 'our light show';
  const safeName = escapeHtml(name);
  const number = pictureNumber.replace(/[\r\n]/g, ' ').trim();
  const safeNumber = escapeHtml(number);
  const safeUrl = escapeHtml(downloadUrl);

  const subject = `Your Pictures with Santa are ready - ${name}`;
  const text = [
    `Your Pictures with Santa from ${name} are ready!`,
    '',
    `Your picture number is: ${number}`,
    '',
    `Download your full-size pictures here (the link works for ${days} days):`,
    downloadUrl,
    '',
    'Want family to have them too? Forward this email to them so they can download the pictures.',
    '',
    "If this wasn't you, just ignore this email.",
  ].join('\n');
  const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
</head>
<body style="margin:0;padding:24px;background:#1a472a;font-family:Georgia,'Times New Roman',serif;">
  <div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:12px;border:4px solid #c41e3a;padding:32px;color:#333333;line-height:1.6;">
    <h1 style="margin:0 0 16px;color:#c41e3a;font-size:26px;text-align:center;">🎅 Your pictures are ready!</h1>
    <p>Your Pictures with Santa from <strong>${safeName}</strong> are ready to download.</p>
    <p style="text-align:center;margin:24px 0;font-size:20px;">Your picture number<br><strong style="font-size:28px;color:#1a472a;">${safeNumber}</strong></p>
    <p style="text-align:center;margin:24px 0;"><a href="${safeUrl}" style="display:inline-block;background:#c41e3a;color:#ffffff;text-decoration:none;font-weight:bold;padding:14px 28px;border-radius:999px;">Get my pictures</a></p>
    <p style="font-size:13px;color:#666666;">They are the full-size pictures, good for printing. The link works for ${days} days.</p>
    <p style="text-align:center;">Want family to have them too? Forward this email to them so they can download the pictures.</p>
    <p style="font-size:13px;color:#666666;">If this wasn't you, just ignore this email.</p>
  </div>
</body>
</html>
  `;
  return { subject, text, html };
}

/**
 * Send the "your pictures are ready" email for a Pictures with Santa sign-up
 */
export async function sendSantaPhotoReady(params: { email: string; pictureNumber: string; siteName: string; downloadUrl: string; days: number }): Promise<PhotoMailResult> {
  try {
    const sanitizedEmail = sanitizeEmailHeader(params.email);
    if (!validator.isEmail(sanitizedEmail)) {
      throw new Error('Invalid email address');
    }

    const { subject, text, html } = createPhotoReadyEmail(params.siteName, params.pictureNumber, params.downloadUrl, params.days);
    const { id } = await deliverMail({ fromName: 'Santa Claus 🎅', to: sanitizedEmail, subject, text, html });
    debugLog('✅ Santa photo ready email sent');
    return { sent: true, messageId: id };
  } catch (error) {
    console.error('❌ Error sending Santa photo ready email:', safeErrorSummary(error));
    return { sent: false, messageId: null };
  }
}

/**
 * Test email configuration
 */
export async function testEmailConnection(): Promise<boolean> {
  try {
    const nodemailer = await import('nodemailer');
    const config = getEmailConfig();
    
    if (!config.auth.user || !config.auth.pass) {
      return false;
    }

    const transporter = nodemailer.default.createTransport(config);
    await transporter.verify();
    return true;
  } catch (error) {
    console.error('Email connection test failed:', error);
    return false;
  }
}

/**
 * Send device offline alert email
 */
export async function sendAlertEmail(deviceName: string, deviceIp: string): Promise<boolean> {
  try {
    console.log(`📧 Sending device alert email for ${deviceName} (${deviceIp})`);
    
    if (!adminAddress()) {
      console.error('❌ Email configuration missing: SMTP_USER (or EMAIL_REPLY_TO) is where alerts go');
      return false;
    }

    // Escape HTML in device name and IP
    const safeName = escapeHtml(deviceName);
    const safeIp = escapeHtml(deviceIp);
    
    const htmlContent = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style>
    body {
      margin: 0;
      padding: 0;
      font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;
      background: #f5f5f5;
    }
    .container {
      max-width: 600px;
      margin: 40px auto;
      background: #ffffff;
      border-radius: 8px;
      overflow: hidden;
      box-shadow: 0 4px 20px rgba(0, 0, 0, 0.1);
      border-left: 5px solid #dc3545;
    }
    .header {
      background: linear-gradient(135deg, #dc3545 0%, #c82333 100%);
      padding: 30px;
      text-align: center;
      color: #ffffff;
    }
    .header h1 {
      margin: 0;
      font-size: 28px;
      font-weight: 600;
    }
    .content {
      padding: 30px;
    }
    .alert-box {
      background: #fff3cd;
      border: 1px solid #ffc107;
      border-radius: 5px;
      padding: 20px;
      margin: 20px 0;
    }
    .device-info {
      background: #f8f9fa;
      padding: 15px;
      border-radius: 5px;
      margin: 15px 0;
      font-family: 'Courier New', monospace;
    }
    .device-info strong {
      color: #dc3545;
    }
    .footer {
      background: #f8f9fa;
      padding: 20px;
      text-align: center;
      color: #6c757d;
      font-size: 12px;
    }
    .status-icon {
      font-size: 48px;
      margin-bottom: 10px;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="status-icon">⚠️</div>
      <h1>Device Offline Alert</h1>
    </div>
    
    <div class="content">
      <div class="alert-box">
        <strong>⚠️ DEVICE OFFLINE</strong>
        <p>A monitored device has failed its health check and is currently offline.</p>
      </div>
      
      <div class="device-info">
        <strong>Device Name:</strong> ${safeName}<br>
        <strong>IP Address:</strong> ${safeIp}<br>
        <strong>Time:</strong> ${new Date().toLocaleString()}<br>
        <strong>Status:</strong> <span style="color: #dc3545;">❌ OFFLINE</span>
      </div>
      
      <p style="color: #666; line-height: 1.6;">
        The device monitoring system has detected that <strong>${safeName}</strong> is not responding to ping requests.
        Please check the device and network connection.
      </p>
      
      <p style="color: #666; font-size: 14px; margin-top: 20px;">
        <strong>Troubleshooting Steps:</strong>
      </p>
      <ul style="color: #666; line-height: 1.8;">
        <li>Verify the device is powered on</li>
        <li>Check network cable connections</li>
        <li>Verify the device IP address is correct (${safeIp})</li>
        <li>Check your network switch/router</li>
        <li>Try accessing the device directly via web browser</li>
      </ul>
      
      <p style="color: #999; font-size: 12px; margin-top: 30px; font-style: italic;">
        Note: You will receive another alert if the device remains offline for more than 1 hour.
      </p>
    </div>
    
    <div class="footer">
      <p>FPP Website Device Monitoring System</p>
      <p>This is an automated alert from your device health monitoring service.</p>
    </div>
  </div>
</body>
</html>
    `;

    await deliverMail({
      fromName: 'Device Monitor',
      to: adminAddress(),
      subject: `⚠️ Device Offline: ${deviceName} (${deviceIp})`,
      text: `DEVICE OFFLINE ALERT\n\nDevice Name: ${deviceName}\nIP Address: ${deviceIp}\nTime: ${new Date().toLocaleString()}\n\nThe device is not responding to ping requests. Please check the device and network connection.`,
      html: htmlContent,
    });

    debugLog('✅ Device alert email sent');
    return true;
  } catch (error) {
    console.error('❌ Error sending device alert email:', error);
    return false;
  }
}

/**
 * Send the monthly dependency report (plain text) to the admin (SMTP_USER, or EMAIL_REPLY_TO)
 */
export async function sendDependencyReportEmail(subject: string, text: string, opts: { fetchImpl?: typeof fetch } = {}): Promise<boolean> {
  try {
    if (!adminAddress()) {
      console.error('❌ Email configuration missing: SMTP_USER (or EMAIL_REPLY_TO) is where reports go');
      return false;
    }
    await deliverMail({ fromName: 'Control Center', to: adminAddress(), subject, text }, opts);
    debugLog('✅ Dependency report email sent');
    return true;
  } catch (error) {
    console.error('❌ Error sending dependency report email:', error);
    return false;
  }
}
