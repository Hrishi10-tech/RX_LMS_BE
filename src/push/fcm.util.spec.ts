import { buildFcmMessage, chunk, deadTokensFromResponse, FCM_MULTICAST_LIMIT } from './fcm.util';

describe('fcm.util', () => {
  it('flags only permanently dead tokens for deletion', () => {
    const tokens = ['ok', 'gone', 'bad', 'transient'];
    const res = {
      responses: [
        { success: true, messageId: 'm1' },
        { success: false, error: { code: 'messaging/registration-token-not-registered' } },
        { success: false, error: { code: 'messaging/invalid-registration-token' } },
        { success: false, error: { code: 'messaging/internal-error' } },
      ],
    } as any;
    expect(deadTokensFromResponse(tokens, res)).toEqual(['gone', 'bad']);
  });

  it('chunks to the multicast limit', () => {
    const tokens = Array.from({ length: 1201 }, (_, i) => `t${i}`);
    const chunks = chunk(tokens, FCM_MULTICAST_LIMIT);
    expect(chunks.map((c) => c.length)).toEqual([500, 500, 201]);
  });

  it('builds the message with url/tag in data and platform options', () => {
    const msg = buildFcmMessage(['a'], {
      title: 'T',
      body: 'B',
      tag: 'Indent:1',
      url: '/open-notification?x=1',
      data: { type: 'INDENT_APPROVED', notificationId: 'n1' },
    });
    expect(msg.notification).toEqual({ title: 'T', body: 'B' });
    expect(msg.data).toEqual({ type: 'INDENT_APPROVED', notificationId: 'n1', url: '/open-notification?x=1', tag: 'Indent:1' });
    expect(msg.android).toEqual({ priority: 'high', notification: { channelId: 'lms_default', tag: 'Indent:1' } });
    expect(msg.apns).toEqual({ payload: { aps: { sound: 'default', threadId: 'Indent:1' } } });
  });
});
