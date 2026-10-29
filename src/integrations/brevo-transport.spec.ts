import { sendViaBrevo, BREVO_ENDPOINT } from './brevo-transport';

describe('sendViaBrevo', () => {
  let calls: { url: string; init: any }[];

  beforeEach(() => {
    calls = [];
    (global as any).fetch = async (url: string, init: any) => {
      calls.push({ url, init });
      return { ok: true, status: 201, text: async () => '' };
    };
  });

  const mail = { to: 'someone@example.com', subject: 'Reset your password', html: '<p>link</p>' };

  it('POSTs over HTTPS, so a blocked SMTP port cannot stop it', async () => {
    await sendViaBrevo('key-123', 'sender@rhythmrx.ai', mail);

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(BREVO_ENDPOINT);
    expect(BREVO_ENDPOINT.startsWith('https://')).toBe(true);
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.headers['api-key']).toBe('key-123');
  });

  it('sends the body shape Brevo documents', async () => {
    await sendViaBrevo('key-123', 'sender@rhythmrx.ai', mail);

    expect(JSON.parse(calls[0].init.body)).toEqual({
      sender: { name: 'Lab Management', email: 'sender@rhythmrx.ai' },
      to: [{ email: 'someone@example.com' }],
      subject: 'Reset your password',
      htmlContent: '<p>link</p>',
    });
  });

  it('surfaces the reason Brevo gave, since that is the only description anyone sees', async () => {
    (global as any).fetch = async () => ({
      ok: false, status: 400, text: async () => '{"message":"Sender not valid"}',
    });

    // The commonest first-run failure: an API key that works, from an address
    // Brevo has not verified. Without the body in the message it reads as a
    // bare 400 and looks like a bug in us.
    await expect(sendViaBrevo('key-123', 'unverified@rhythmrx.ai', mail))
      .rejects.toThrow(/Sender not valid/);
  });

  it('still throws when the error body cannot be read', async () => {
    (global as any).fetch = async () => ({
      ok: false, status: 401, text: async () => { throw new Error('no body'); },
    });

    await expect(sendViaBrevo('bad-key', 'sender@rhythmrx.ai', mail))
      .rejects.toThrow(/HTTP 401/);
  });
});
