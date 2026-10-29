/**
 * The public origin the app is opened on, for links the backend emails
 * (password reset, fixed assets). Trailing slashes are dropped: with
 * `APP_URL=https://rxlms.sbs/` the reset link came out as
 * `https://rxlms.sbs//reset-password?token=…`, which the router does not
 * match, so the person clicking it landed on the login page instead.
 */
export function appUrl(): string {
  return (process.env.APP_URL || 'http://localhost:5173').trim().replace(/\/+$/, '');
}
