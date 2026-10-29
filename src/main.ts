import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { ValidationPipe } from '@nestjs/common';
import { json, urlencoded } from 'express';
import { HttpExceptionFilter } from './common/filters';
import { rejectNullBytes } from './common/middleware';
import { ErrorLogService } from './errors-log';
import { TransformInterceptor } from './common/interceptors';
import helmet from 'helmet';
import compression from 'compression';
import { RedisIoAdapter } from './communication/redis-io.adapter';

async function bootstrap() {
  // Startup validation: required environment variables
  const errors: string[] = [];
  if (!process.env.DATABASE_URL) {
    errors.push('DATABASE_URL is required');
  }
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    errors.push('JWT_SECRET is required and must be at least 32 characters');
  }
  if (!process.env.JWT_REFRESH_SECRET || process.env.JWT_REFRESH_SECRET.length < 32) {
    errors.push('JWT_REFRESH_SECRET is required and must be at least 32 characters');
  }
  // VAULT_SECRET_KEY is the AES-256 key for the credential vault AND the
  // off-site backup encryption. The crypto layer slices its first 32 bytes as
  // the key, so a shorter value yields a weak/invalid key that only fails
  // mid-operation (mid-backup, mid-vault-write). Fail fast at boot instead.
  if (!process.env.VAULT_SECRET_KEY || process.env.VAULT_SECRET_KEY.length < 32) {
    errors.push('VAULT_SECRET_KEY is required and must be at least 32 characters');
  }
  // The values copied from .env.example are long enough to pass the checks
  // above, and they are public. Said loudly rather than refused, so a box that
  // happens to run on them is not taken down by a deploy — but it must change.
  for (const k of ['JWT_SECRET', 'JWT_REFRESH_SECRET', 'VAULT_SECRET_KEY']) {
    if (/CHANGE_ME/i.test(process.env[k] ?? '')) {
      console.error(`[config] ${k} is still the placeholder from .env.example — anyone can read it. Set a random value.`);
    }
  }
  if (errors.length > 0) {
    console.error('Startup validation failed:\n  ' + errors.join('\n  '));
    process.exit(1);
  }

  const app = await NestFactory.create(AppModule);

  // Proxy trust, and why it defaults to OFF.
  //
  // `trust proxy` makes Express derive `req.ip` from the X-Forwarded-For
  // header — which is what the global ThrottlerGuard keys on. That is correct
  // ONLY when a proxy you control terminates the connection and rewrites that
  // header. It was hardcoded to `1`, but nothing proxies this API: compose
  // publishes the backend directly on 127.0.0.1:3000 and the frontend bundle
  // points straight at it (nginx.conf serves static files only — it has no
  // `location /api` block despite its comment). So the header was
  // client-supplied, and every per-IP throttle was bypassable by rotating it.
  //
  // Demonstrated against the running stack: 40 logins with no header gave
  // 30x401 then 10x429; the same 40 with a rotating X-Forwarded-For gave
  // 40x401 and zero 429s, while a header-less control was still throttled.
  // Same on forgot-password (5/min): 8 requests with rotating headers all
  // returned 201, i.e. an unbounded password-reset mail flood.
  //
  // Set TRUST_PROXY when a reverse proxy IS in front of the API. Prefer naming
  // the proxy rather than a hop count — `TRUST_PROXY=10.0.0.5` or a CIDR —
  // because a hop count still trusts whatever the immediate client sends when
  // there is no proxy. `TRUST_PROXY=true`/`1` is accepted for platform
  // deployments (Railway et al.) that always terminate at their own edge.
  const trustProxy = (process.env.TRUST_PROXY ?? '').trim();
  if (trustProxy) {
    // The boolean keywords are matched case-insensitively, and `false` is
    // honoured explicitly. Both matter: `TRUST_PROXY=True` used to fall through
    // to the IP/CIDR branch and be handed to Express as a literal address
    // string, and `TRUST_PROXY=false` — the obvious thing to write when you
    // mean "don't" — did the same, which is the opposite of what was asked for.
    // The IP/CIDR branch keeps the original string, since that's what Express
    // parses.
    const keyword = trustProxy.toLowerCase();
    const value =
      keyword === 'true' ? true
      : keyword === 'false' ? false
      : /^\d+$/.test(trustProxy) ? Number(trustProxy)
      : trustProxy; // IP / CIDR / comma-separated list — Express parses these
    (app.getHttpAdapter().getInstance() as any).set('trust proxy', value);
  } else {
    // Explicit rather than implicit: say out loud that XFF is untrusted.
    (app.getHttpAdapter().getInstance() as any).set('trust proxy', false);
  }

  // Security: HTTP header hardening + strict CSP. The default helmet
  // policy is permissive — we lock script-src/style-src to self so an
  // XSS via a stored field can't pull arbitrary remote JS. Drive blob
  // URLs (used by the feedback attachment viewer) are allowed via blob:.
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"], // Tailwind's runtime classes
        imgSrc: ["'self'", 'data:', 'blob:'],
        mediaSrc: ["'self'", 'blob:'],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
        objectSrc: ["'none'"],
      },
    },
    crossOriginResourcePolicy: { policy: 'same-site' },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  }));

  // Compress API responses. nginx gzips the static bundle in front of the
  // frontend; nothing was doing the same for the JSON, and the JSON is where
  // the weight is — /indents?take=200 went out as 258 kB that gzips to 31 kB,
  // and the approvals page pulls half a megabyte of it on load. An 8x
  // reduction on every list in the app for one line of middleware.
  //
  // `threshold` leaves small bodies alone: below about a kilobyte the gzip
  // header costs more than it saves, and most writes here return one row.
  app.use(compression({ threshold: 1024 }));

  // Security: Restrict CORS to an explicit allow-list. We deliberately
  // do NOT honour a wildcard '*' anywhere — if the env contains it, we
  // fail at startup so the misconfiguration surfaces immediately rather
  // than at runtime where it'd silently expose every endpoint to any
  // origin with credentials.
  const isProduction = process.env.NODE_ENV === 'production';
  if (isProduction && !process.env.CORS_ORIGINS) {
    console.error('CORS_ORIGINS env var is required in production');
    process.exit(1);
  }
  // Rate limiting, loudly, because its failure mode is silence. A weakened
  // throttle looks exactly like a working one until someone is brute-forcing
  // an account, and the value can arrive from a compose default that nobody
  // typed — which is how production ended up effectively unthrottled.
  if (isProduction) {
    const mult = Number(process.env.THROTTLE_MULTIPLIER);
    if (Number.isFinite(mult) && mult > 1) {
      console.error(
        `[config] THROTTLE_MULTIPLIER=${mult} in production. Every rate limit is ` +
        `${mult}x weaker than designed — login allows ${30 * Math.floor(mult)}/min ` +
        `instead of 30, so there is effectively no brute-force protection. This ` +
        `setting exists for the test suite only. Unset it and restart.`,
      );
    }
  }

  // Outbound-email configuration. Neither of these can fail loudly at the
  // point of use: forgotPassword always answers `{ ok: true }` (so an attacker
  // can't probe which addresses exist), which means a missing sender or a
  // localhost APP_URL produces a "check your inbox" screen and nothing else —
  // no error anywhere a user or an admin would look. So we say it once, at
  // boot, where someone deploying can actually see it.
  if (isProduction) {
    if (/\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(process.env.APP_URL ?? '')) {
      console.warn(
        `[config] APP_URL is ${process.env.APP_URL} — every emailed link (password reset, fixed assets) ` +
        'will point at this machine and will not work for anyone else. Set it to the public origin.',
      );
    }
    if (!process.env.APP_URL) {
      console.warn(
        '[config] APP_URL is not set. Every link the backend emails — password reset, ' +
        'fixed assets — will point at http://localhost:5173 and will not work for anyone. ' +
        'Set APP_URL to the public origin (e.g. https://your-domain).',
      );
    }
    // Either transport will do. Brevo goes over HTTPS and is the one that works
    // on a host that blocks outbound SMTP (Railway Free/Trial/Hobby do).
    const brevoReady = !!(process.env.BREVO_API_KEY &&
      (process.env.BREVO_SENDER_EMAIL || process.env.VAULT_RESET_EMAIL));
    const gmailReady = !!(process.env.VAULT_RESET_EMAIL && process.env.VAULT_RESET_EMAIL_PASSWORD);
    if (!brevoReady && !gmailReady) {
      console.warn(
        '[config] No outbound mail transport is configured, so password reset and ' +
        'vault OTPs will silently do nothing. Set either BREVO_API_KEY + ' +
        'BREVO_SENDER_EMAIL (HTTPS — required on hosts that block SMTP, such as ' +
        'Railway Free/Trial/Hobby), or VAULT_RESET_EMAIL + ' +
        'VAULT_RESET_EMAIL_PASSWORD (Gmail SMTP, needs a Google App Password).',
      );
    } else if (gmailReady && !brevoReady) {
      console.warn(
        '[config] Mail is configured for Gmail SMTP only. If this host blocks ' +
        'outbound SMTP (Railway Free/Trial/Hobby block ports 25/465/587/2525), ' +
        'every send will fail at the network layer regardless of credentials. ' +
        'Set BREVO_API_KEY to send over HTTPS instead.',
      );
    }
  }

  const allowedOrigins = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(',').map(o => o.trim()).filter(Boolean)
    : ['http://localhost:5173', 'http://localhost:3000'];
  if (allowedOrigins.includes('*')) {
    console.error('CORS_ORIGINS must not contain "*" — list explicit origins instead.');
    process.exit(1);
  }
  app.enableCors({
    origin: (origin, callback) => {
      // Allow no-origin requests (curl, server-to-server, mobile apps).
      // For browser requests, only allow listed origins — no wildcard.
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
      } else {
        callback(new Error(`Origin ${origin} not allowed by CORS`));
      }
    },
    credentials: true,
    // Let the browser cache the preflight for a day.
    //
    // Without this there is no Access-Control-Max-Age header, so Chrome must
    // re-ask permission before every single cross-origin call: measured on one
    // dashboard load, 6 GETs cost 6 extra OPTIONS round trips. That is 100%
    // request overhead on the entire API, for every user, all day — the
    // cheapest thing on the whole scaling list to remove.
    //
    // A day is safe because the value being cached is the CORS *policy* (which
    // origins, methods and headers are allowed), not anything about the user
    // or their session. Changing the allowlist means a redeploy, and 24h is
    // also the ceiling Chrome will honour, so asking for more buys nothing.
    maxAge: 86_400,
  });

  // Body size limits — tight. File uploads use multer with their own
  // limits, so JSON / urlencoded bodies should never need megabytes.
  // 1 MB JSON covers the largest legit DTO (BOM with hundreds of items).
  // Lowering from 10 MB closes a wide payload-DoS / prototype-pollution
  // attack window.
  //
  // Body parsers go AFTER cors, not before. A body the parser rejects (bad
  // JSON, over 1 MB) is answered right here, by express, before any later
  // middleware runs. Parsed ahead of cors, that 400 went out with no
  // Access-Control-Allow-Origin, so the browser threw the response away and
  // the app showed "Can't reach the server" instead of the actual error.
  app.use(json({ limit: '1mb' }));
  app.use(urlencoded({ limit: '1mb', extended: true }));

  // Before anything touches the database: a NUL byte cannot be stored in
  // Postgres text, so it reached the driver, threw, and came back as a 500
  // from every route with a string path parameter. See the middleware for why
  // this rejects rather than strips.
  app.use(rejectNullBytes);

  app.setGlobalPrefix('api');

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );

  // Every API response is per-user data. Say so, on every one of them.
  //
  // Express sends an ETag by default and nothing here sent Cache-Control at
  // all, so responses were cacheable by default heuristics — and, with no
  // `private`, a shared cache (CDN, corporate proxy, anything in front of the
  // app in production) is permitted to hand one user's inventory, indents or
  // payments to the next person who asks for the same URL. Two users hitting
  // GET /api/inventory share a URL and differ only by Authorization header,
  // which a shared cache does not key on unless told to.
  //
  // `private` bars shared caches; `no-store` stops the browser writing it to
  // disk, which matters on the shared lab terminals this app is used from;
  // `must-revalidate` closes the stale-while-error window. Vary: Authorization
  // is belt and braces for any cache that ignores the above.
  //
  // Applied before the route handlers so a handler can still override it for
  // something genuinely public.
  app.use((_req: any, res: any, next: any) => {
    res.setHeader('Cache-Control', 'private, no-store, must-revalidate');
    res.setHeader('Vary', 'Authorization');
    next();
  });

  // Hand the filter the error log, so an unhandled exception lands in a table
  // somebody reads rather than only on stdout. Resolved from the container
  // rather than constructed, and tolerated as absent: a filter that cannot be
  // built must not stop the app serving.
  let errorLogForFilter: ErrorLogService | undefined;
  try {
    errorLogForFilter = app.get(ErrorLogService, { strict: false });
  } catch {
    errorLogForFilter = undefined;
  }
  app.useGlobalFilters(new HttpExceptionFilter(errorLogForFilter));
  app.useGlobalInterceptors(new TransformInterceptor());

  // Multi-replica messaging. With REDIS_URL set, Socket.IO rooms are shared
  // across every backend replica via Redis pub/sub; without it we keep the
  // stock in-memory adapter (correct for a single replica, zero overhead).
  if (process.env.REDIS_URL) {
    const redisAdapter = new RedisIoAdapter(app);
    if (await redisAdapter.connect(process.env.REDIS_URL)) {
      app.useWebSocketAdapter(redisAdapter);
    }
  }

  // Shut down on the orchestrator's terms. Without this a redeploy kills the
  // process where it stands: open transactions are cut mid-flight and the
  // Prisma pool is never drained. `enableShutdownHooks` lets Nest run module
  // teardown (PrismaService.onModuleDestroy disconnects) when SIGTERM arrives,
  // which is exactly what Docker and Railway send before replacing a container.
  app.enableShutdownHooks();

  await app.listen(process.env.PORT || 3000);
}

// Last-resort safety net. Any promise rejection that escapes a route
// handler's try/catch lands here. Without these, the Node process
// silently dies + the app goes dark for everyone — worst possible
// failure mode in production. Log + exit so the process manager (pm2 /
// systemd / docker restart policy) brings it back up clean.
//
// We exit on uncaughtException (state is unknown — keep running risks
// data corruption) but only LOG unhandledRejection — in practice most
// of these are recoverable; promoting them to a crash would be too
// aggressive. Tune later if a specific repeating rejection causes pain.
process.on('unhandledRejection', (reason: any, promise) => {
  console.error('[FATAL] Unhandled promise rejection:', reason, promise);
});
process.on('uncaughtException', (error) => {
  console.error('[FATAL] Uncaught exception:', error);
  process.exit(1);
});

bootstrap();
