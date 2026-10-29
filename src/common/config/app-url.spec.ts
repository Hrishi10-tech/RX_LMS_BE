import { appUrl } from './app-url';

describe('appUrl', () => {
  const before = process.env.APP_URL;
  afterAll(() => { process.env.APP_URL = before; });

  it('drops trailing slashes so links do not get a double slash', () => {
    process.env.APP_URL = 'https://rxlms.sbs/';
    expect(`${appUrl()}/reset-password`).toBe('https://rxlms.sbs/reset-password');
    process.env.APP_URL = ' https://rxlms.sbs// ';
    expect(appUrl()).toBe('https://rxlms.sbs');
  });

  it('falls back to the local frontend when unset', () => {
    delete process.env.APP_URL;
    expect(appUrl()).toBe('http://localhost:5173');
  });
});
