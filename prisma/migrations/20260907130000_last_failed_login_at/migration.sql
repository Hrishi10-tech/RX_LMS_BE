-- Give the brute-force counter a window.
--
-- `User.failedLoginAttempts` was a LIFETIME accumulator: it is only ever
-- zeroed by a successful login or a password change, never by the lockout
-- expiring. So an account that drifted to 10 failures over months would be
-- re-locked for 15 minutes by every subsequent typo, and three live accounts
-- were already carrying stale failures. With a timestamp, failures outside the
-- window are ignored when counting.
ALTER TABLE "User" ADD COLUMN "lastFailedLoginAt" TIMESTAMP(3);
