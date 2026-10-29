# Database migrations — workflow

Every schema change goes through Prisma Migrate. **Do not use `prisma db push`** —
it bypasses the migration history and risks silent data loss in production.

## Daily flow (developing a schema change)

1. Edit `prisma/schema.prisma`.
2. Run:
   ```bash
   npm run prisma:migrate -- --name what_you_changed
   ```
   This creates a new file under `prisma/migrations/<timestamp>_what_you_changed/migration.sql`,
   applies it to your local dev DB, and regenerates the Prisma client.
3. Review the generated SQL. If it does something destructive (DROP COLUMN, DROP TABLE),
   confirm that's what you want before committing.
4. Commit BOTH the schema change AND the new `migration.sql` file.

## Production deploy

```bash
npm run prisma:migrate:deploy
```

`migrate deploy` only applies migration files that aren't yet in the
`_prisma_migrations` table. It **never auto-diffs against your schema** — so
it physically cannot drop a column or table that isn't called out in a
migration file. Safe for prod.

## Useful commands

```bash
npm run prisma:migrate:status   # show what's applied vs pending
npm run prisma:migrate:reset    # NUKE local dev DB + re-apply everything (DEV ONLY)
npm run prisma:generate         # regenerate the Prisma client (after schema edit, no migration)
```

## Why we don't use `db push` anymore

`db push` is fine for prototyping but in production it would happily drop
columns and tables to make the live DB match `schema.prisma`. Migrations
are deterministic, reviewable SQL files committed to git — they double as
an audit trail of every schema change ever made.

## Baseline note (one-time setup, already done)

This project ran on `db push` for a while before we switched to migrations.
The 29 historical migration files + the `20260525130703_bom_lists_feedback_quotations_backup_config`
catch-up migration together represent the entire current schema. All of them
are marked as already applied in the database. Future schema changes start
from this point.
