-- Keep an admin-readable copy of passwords that an admin issued, so the Super
-- Admin users page can show the credential rather than the bcrypt hash.
--
-- Context, because this looks alarming out of context: in this deployment
-- managers/admins/super-admins create accounts and choose the password, then
-- pass it to the person. The issuing admin therefore already knows it, and the
-- page exists so they can look it up again later. `User.password` is untouched
-- and stays the bcrypt hash — it remains the only value login is ever checked
-- against. These columns are a side-copy for display, AES-256-GCM encrypted
-- under VAULT_SECRET_KEY (the same envelope PlatformCredential uses), and are
-- never selected into a list response.
--
-- All six columns are nullable with no default, so this is a metadata-only
-- ALTER and no existing row is rewritten. Every existing user starts NULL: the
-- current bcrypt hashes cannot be reversed, so nobody's present password can
-- appear here. They fill in as passwords are next set.
--
-- Deliberately NOT written on the forgot-password flow — a password the user
-- chose themselves is one nobody else knows, and it stays that way. That path
-- clears these columns and stamps visiblePasswordSelfChangedAt instead, so the
-- page can say "changed by the user" rather than show a password that no
-- longer works.
ALTER TABLE "User"
  -- AES-256-GCM envelope. Ciphertext is useless without the key, but it is
  -- still credential material, so it never leaves the server either: only the
  -- role-gated, audit-logged GET /users/:id/password decrypts one.
  ADD COLUMN "visiblePasswordEnc" TEXT,
  ADD COLUMN "visiblePasswordIv" TEXT,
  ADD COLUMN "visiblePasswordAuthTag" TEXT,
  -- Provenance, for the "set by X on Y" line. Not secrets. Stored as a name
  -- rather than a user FK because it exists to be rendered — the authoritative
  -- who-did-what record is in ApprovalHistory, keyed by actor id.
  ADD COLUMN "visiblePasswordSetByName" TEXT,
  ADD COLUMN "visiblePasswordSetAt" TIMESTAMP(3),
  -- Set when the user picked their own password, which also clears the three
  -- columns above. Distinguishes "they changed it, so we don't have it" from
  -- "never recorded" — otherwise both are just NULL and the page would have to
  -- guess which of the two it is looking at.
  ADD COLUMN "visiblePasswordSelfChangedAt" TIMESTAMP(3);
