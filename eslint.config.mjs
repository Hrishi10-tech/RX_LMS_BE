// @ts-check
import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';

/**
 * Flat ESLint config (ESLint v9) for the NestJS backend.
 *
 * Scope decision: we lint with the *syntactic* recommended sets
 * (`eslint.configs.recommended` + `tseslint.configs.recommended`) rather than
 * the type-checked variants. Type-aware linting needs a full program build per
 * run and would flood this large, already-typechecked codebase with stylistic
 * noise — `tsc --noEmit` already guards type safety in CI, so ESLint's job here
 * is catching genuine bugs (unsafe equality, unreachable code, accidental
 * globals), not re-litigating types.
 *
 * A few recommended rules are relaxed below because they fight intentional,
 * pervasive patterns in this codebase (NestJS DI uses `any` on decorated
 * params; empty catch blocks swallow best-effort cleanup). Each is scoped, not
 * blanket-disabled.
 */
export default tseslint.config(
  {
    // Build output, generated Prisma client, and the config file itself.
    ignores: ['dist/**', 'coverage/**', 'prisma/migrations/**', 'eslint.config.mjs'],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      globals: { ...globals.node, ...globals.jest },
      sourceType: 'commonjs',
    },
    rules: {
      // NestJS leans on `any` for decorated params (@CurrentUser() user: any,
      // request pipes, Prisma JSON columns). Forbidding it would mean ~hundreds
      // of churned signatures with no safety win that tsc doesn't already give.
      '@typescript-eslint/no-explicit-any': 'off',
      // Unused vars are a real smell but shouldn't fail the build — surface as
      // warnings, and let `_`-prefixed args/catches opt out (DI ctor params,
      // intentionally-ignored callback args).
      '@typescript-eslint/no-unused-vars': [
        'warn',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
          ignoreRestSiblings: true,
        },
      ],
      // Abstract method stubs / no-op lifecycle hooks are legitimate in Nest.
      '@typescript-eslint/no-empty-function': 'off',
      // Best-effort cleanup blocks (try { ... } catch {}) are intentional.
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
);
