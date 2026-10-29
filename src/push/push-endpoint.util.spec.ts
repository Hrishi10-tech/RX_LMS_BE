import { isAllowedPushEndpoint } from './push-endpoint.util';

describe('isAllowedPushEndpoint', () => {
  it('accepts the endpoints real browsers hand out', () => {
    for (const ok of [
      'https://fcm.googleapis.com/fcm/send/abc:APA91b',
      'https://updates.push.services.mozilla.com/wpush/v2/gAAAAA',
      'https://web.push.apple.com/QGx9',
      'https://wns2-par02p.notify.windows.com/w/?token=BQYAAA',
      'https://api.push.apple.com/3/device/abc',
      'https://fcm.googleapis.com:443/fcm/send/x',
    ]) {
      expect(isAllowedPushEndpoint(ok)).toBe(true);
    }
  });

  it('refuses internal addresses and raw IPs (the SSRF)', () => {
    for (const bad of [
      'https://169.254.169.254/latest/meta-data/',
      'https://10.0.0.5/admin',
      'https://localhost/',
      'https://[::1]/',
      'https://internal.example.com/hook',
    ]) {
      expect(isAllowedPushEndpoint(bad)).toBe(false);
    }
  });

  it('refuses look-alike hosts', () => {
    for (const bad of [
      'https://fcm.googleapis.com.evil.com/x',
      'https://evilfcm.googleapis.com/x',
      'https://evil-push.apple.com/x',
      'https://notify.windows.com/x',
      'https://push.services.mozilla.com/x',
    ]) {
      expect(isAllowedPushEndpoint(bad)).toBe(false);
    }
  });

  it('refuses http, odd ports, credentials and non-strings', () => {
    expect(isAllowedPushEndpoint('http://fcm.googleapis.com/fcm/send/x')).toBe(false);
    expect(isAllowedPushEndpoint('https://fcm.googleapis.com:8443/fcm/send/x')).toBe(false);
    expect(isAllowedPushEndpoint('https://user:pw@fcm.googleapis.com/fcm/send/x')).toBe(false);
    expect(isAllowedPushEndpoint('not a url')).toBe(false);
    expect(isAllowedPushEndpoint(undefined)).toBe(false);
    expect(isAllowedPushEndpoint(42)).toBe(false);
  });
});
