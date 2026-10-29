/**
 * Brevo's transactional email API, as a plain function with no framework
 * imports — which is also what makes it testable: NestJS 12 is ESM-only, so a
 * spec that reaches `@nestjs/common` cannot load under Jest at all.
 *
 * Why an HTTPS transport exists alongside the SMTP one: Railway blocks
 * outbound SMTP (25/465/587/2525) on Free, Trial and Hobby. That block is at
 * the network layer, so nodemailer never reaches the authentication step and
 * no credential can work around it. This is a plain HTTPS POST, which is not
 * blocked.
 */
export const BREVO_ENDPOINT = 'https://api.brevo.com/v3/smtp/email';
const SENDER_NAME = 'Lab Management';

export interface BrevoMail {
  to: string;
  subject: string;
  html: string;
}

export async function sendViaBrevo(apiKey: string, sender: string, mail: BrevoMail): Promise<void> {
  // Node 20 has fetch built in — no HTTP client dependency for this.
  const res = await fetch(BREVO_ENDPOINT, {
    method: 'POST',
    headers: {
      'api-key': apiKey,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({
      sender: { name: SENDER_NAME, email: sender },
      to: [{ email: mail.to }],
      subject: mail.subject,
      htmlContent: mail.html,
    }),
  });

  if (!res.ok) {
    // Brevo puts the real reason in the body ("Sender not valid", a bad key,
    // the daily cap). Surface it — the caller logs this, and it is the only
    // description of the failure that reaches anyone. forgotPassword answers
    // "if an account exists..." either way, by design.
    const detail = await res.text().catch(() => '');
    throw new Error(`Brevo rejected the message (HTTP ${res.status}): ${detail.slice(0, 300)}`);
  }
}
