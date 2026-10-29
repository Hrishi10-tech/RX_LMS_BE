import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
// A top-level import, not require(): `npm test` runs Jest in ESM mode, where
// require is not defined. Same trap as __dirname, one test lower down.
import { createHash } from 'crypto';
import { join } from 'path';

/**
 * `backend/.env.example` is the only env template that travels with a
 * deployment: it sits inside the backend folder that gets zipped and handed
 * over. The repo ROOT also has a `.env.example`, for docker-compose — and the
 * two had silently diverged, with the root one documenting outbound email and
 * the shipped one not mentioning it at all.
 *
 * The cost was not theoretical. Password reset was dead in production for
 * weeks: APP_URL and the two mail variables were never in the template the
 * deployer read, so they were never set, and the reset endpoint answers
 * "if an account exists, a link has been sent" whether or not mail works. No
 * error surfaced anywhere.
 *
 * So: every variable the backend reads must appear in the template the
 * backend ships with. Commented-out lines count — an optional variable still
 * has to be discoverable by someone setting up a new environment.
 */
describe('backend/.env.example', () => {
  // Resolved from the working directory rather than `__dirname`: `npm test`
  // runs Jest in ESM mode, where `__dirname` does not exist. Jest's rootDir is
  // the backend folder, so cwd is it — but tolerate being run from the repo
  // root too, so the test fails for a real reason or not at all.
  const backendRoot = [process.cwd(), join(process.cwd(), 'backend')].find((dir) =>
    existsSync(join(dir, '.env.example')) && existsSync(join(dir, 'src')),
  );
  if (!backendRoot) throw new Error('Could not locate the backend folder from ' + process.cwd());

  const sourceFiles = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === 'dist') continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
      else if (/\.tsx?$/.test(entry) && !/\.spec\.tsx?$/.test(entry)) out.push(full);
    }
    return out;
  };

  it('documents every environment variable the backend reads', () => {
    const used = new Set<string>();
    for (const file of sourceFiles(join(backendRoot, 'src'))) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(/process\.env\.([A-Z_][A-Z0-9_]*)/g)) used.add(m[1]);
    }

    const template = readFileSync(join(backendRoot, '.env.example'), 'utf8');
    const documented = new Set(
      [...template.matchAll(/^#?\s*([A-Z_][A-Z0-9_]*)=/gm)].map((m) => m[1]),
    );

    const missing = [...used].filter((name) => !documented.has(name)).sort();
    expect(missing).toEqual([]);
  });

  // Documenting a variable is only half of it. APP_URL was READ by the code and
  // (in the repo-root template) documented, and still did nothing in production
  // — because docker-compose never passed it into the container, so setting it
  // in .env had no effect at all. The storage settings had the same hole: nine
  // variables, none plumbed through, so STORAGE_PROVIDER=s3 silently left the
  // app writing to a container-local disk.
  //
  // A variable the deployer can set and the app cannot see is worse than an
  // undocumented one: it looks configured.
  it('passes every documented variable through docker-compose to the container', () => {
    const composePath = join(backendRoot, '..', 'docker-compose.yml');
    if (!existsSync(composePath)) return;
    const compose = readFileSync(composePath, 'utf8');

    // The backend service's environment block only.
    const backendBlock = compose.slice(
      compose.indexOf('\n  backend:'),
      compose.indexOf('\n  frontend:') > 0 ? compose.indexOf('\n  frontend:') : undefined,
    );
    const passed = new Set(
      [...backendBlock.matchAll(/^ {6}([A-Z_][A-Z0-9_]*):/gm)].map((m) => m[1]),
    );

    const template = readFileSync(join(backendRoot, '.env.example'), 'utf8');
    // Uncommented entries only: a commented line is "here is the knob", not
    // "this environment sets it".
    const documented = [...template.matchAll(/^([A-Z_][A-Z0-9_]*)=/gm)].map((m) => m[1]);

    // NODE_ENV is set by the Dockerfile's runtime stage, not by compose.
    const missing = documented.filter((n) => n !== 'NODE_ENV' && !passed.has(n)).sort();
    expect(missing).toEqual([]);
  });

  // A default is what an environment gets when nobody decided. For a security
  // control, "nobody decided" must mean the safe value — this defaulted to 50
  // so the e2e suite could hammer the API, and every deployment using the file
  // inherited 50x weaker rate limits with nothing in any .env to show for it.
  it('never weakens a security control by default in docker-compose', () => {
    const composePath = join(backendRoot, '..', 'docker-compose.yml');
    if (!existsSync(composePath)) return;
    const compose = readFileSync(composePath, 'utf8');

    const m = compose.match(/THROTTLE_MULTIPLIER:\s*\$\{THROTTLE_MULTIPLIER:-([^}]*)\}/);
    expect(m).not.toBeNull();
    // 1 is production behaviour (see throttle.ts: anything <= 1 is a no-op).
    expect(Number(m![1])).toBeLessThanOrEqual(1);

    // The destructive wipe endpoint must not be switched on by a default either.
    const wipe = compose.match(/ALLOW_TEST_DATA_WIPE:\s*\$\{ALLOW_TEST_DATA_WIPE:-([^}]*)\}/);
    if (wipe) expect(wipe[1].trim()).not.toBe('true');
  });

  // The CSP pins a sha256 of the inline theme-bootstrap script in index.html.
  // The two live in different files, so editing the script silently invalidates
  // the hash — and the symptom is not a failing build or a console warning, it
  // is a production page that renders with the wrong theme on first paint, or
  // white-screens if that script ever does more. Nothing would catch it before
  // a user did.
  it('keeps the CSP script hash in step with index.html', () => {
    const fe = join(backendRoot, '..', 'frontend');
    const cspPath = join(fe, 'csp.conf');
    const htmlPath = join(fe, 'index.html');
    if (!existsSync(cspPath) || !existsSync(htmlPath)) return;

    const inline = readFileSync(htmlPath, 'utf8').match(/<script>([\s\S]*?)<\/script>/);
    // If index.html loses its inline script, the hash in csp.conf is dead
    // weight and should be removed with it.
    expect(inline).not.toBeNull();

    const expected = 'sha256-' + createHash('sha256').update(inline![1]).digest('base64');

    const pinned = readFileSync(cspPath, 'utf8').match(/sha256-[A-Za-z0-9+/=]+/);
    expect(pinned).not.toBeNull();
    expect(pinned![0]).toBe(expected);
  });

  // nginx.conf gained `include` directives for the security headers and the
  // CSP. nginx refuses to START on a missing include, so a Dockerfile that
  // copies nginx.conf and not its includes does not degrade — it takes the
  // whole frontend down. Deploying is exactly when that is discovered.
  it('copies every file nginx.conf includes into the frontend image', () => {
    const fe = join(backendRoot, '..', 'frontend');
    const confPath = join(fe, 'nginx.conf');
    const dockerPath = join(fe, 'Dockerfile');
    if (!existsSync(confPath) || !existsSync(dockerPath)) return;

    const included = [
      ...readFileSync(confPath, 'utf8').matchAll(/^\s*include\s+\/etc\/nginx\/conf\.d\/([^;\s]+)\s*;/gm),
    ].map((m) => m[1]);

    const dockerfile = readFileSync(dockerPath, 'utf8');
    const missing = [...new Set(included)].filter((f) => {
      // Either copied by name, or swept in by a directory-wide COPY.
      if (dockerfile.includes(f)) return false;
      return !/COPY\s+\S*conf\.d\S*\s/.test(dockerfile);
    }).sort();

    expect(missing).toEqual([]);
    // And they have to actually exist in the repo.
    for (const f of new Set(included)) expect(existsSync(join(fe, f))).toBe(true);
  });

  // The frontend has the same failure mode with a shorter fuse: Vite inlines
  // VITE_* into the bundle at BUILD time, so a value missing from its template
  // is not a setting someone forgot to set — it is a value compiled wrong into
  // an artefact that then looks fine until a real user loads it.
  it('documents every VITE_ variable the frontend reads', () => {
    const frontendRoot = join(backendRoot, '..', 'frontend');
    if (!existsSync(join(frontendRoot, '.env.example'))) return;

    const used = new Set<string>();
    for (const file of sourceFiles(join(frontendRoot, 'src'))) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(/import\.meta\.env\.(VITE_[A-Z0-9_]*)/g)) used.add(m[1]);
    }

    const template = readFileSync(join(frontendRoot, '.env.example'), 'utf8');
    const documented = new Set(
      [...template.matchAll(/^#?\s*([A-Z_][A-Z0-9_]*)=/gm)].map((m) => m[1]),
    );

    const missing = [...used].filter((name) => !documented.has(name)).sort();
    expect(missing).toEqual([]);
  });
});
