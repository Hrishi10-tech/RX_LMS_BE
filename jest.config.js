/**
 * Jest config for the NestJS backend.
 *
 * Scope: this harness covers the *pure, high-risk* logic surfaced by the audit
 * — the indent status rollup state machine, the FX approval gate (fail-closed),
 * currency validation, and the BOM requester-issue-qty helper. These are the
 * functions where a regression silently corrupts procurement/payment state, so
 * they're extracted as pure functions and locked down here. It is intentionally
 * NOT a full e2e/integration harness against the live DB (the dev DB holds real
 * imported data); controller authz + throttle enforcement are verified by the
 * runtime dev-JWT probe instead.
 *
 * ts-jest compiles against the project tsconfig, so tests share the exact types
 * the app builds with.
 */
module.exports = {
  preset: 'ts-jest/presets/default-esm',
  extensionsToTreatAsEsm: ['.ts'],
  testEnvironment: 'node',
  rootDir: 'src',
  testRegex: '.*\\.spec\\.ts$',
  moduleFileExtensions: ['ts', 'js', 'json'],
  // The big service modules pull a wide import graph; tsconfig.spec.json enables
  // isolatedModules so ts-jest transpiles per-file (faster) and skips the slow
  // whole-program type-check that tsc already guards in CI.
  transform: {
    '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.spec.json', useESM: true }],
  },
  // NestJS 12 is ESM-only — no CommonJS build at all. The app itself is fine
  // (it compiles to CJS and Node happily require()s an ESM dependency), but
  // Jest's own module registry cannot, so this harness runs as ESM.
  //
  // Without it, the three suites that import a service died on
  // `import.meta` inside @nestjs/common — including the indent rollup state
  // machine, which is the single thing this harness exists to protect.
  // Nothing reported it: a suite that "failed to run" is not a failing test,
  // so `jest` exited saying 30 passed, and the e2e suite tests the running
  // app rather than this harness. Both were green while 3 of 5 suites were
  // not executing.
  moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
  clearMocks: true,
};
