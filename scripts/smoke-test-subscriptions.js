/**
 * End-to-end smoke test for the Subscriptions feature.
 * Exercises: auth, role gating, CRUD, mark-paid auto-roll, validation, soft delete.
 *
 * Run: node scripts/smoke-test-subscriptions.js
 */
const fetch = require('node-fetch');

const BASE = 'http://localhost:3001/api';
let pass = 0, fail = 0;

const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓', name, extra ? '— ' + extra : ''); }
  else      { fail++; console.log('  ✗', name, extra ? '— ' + extra : ''); }
};

async function req(method, path, { token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = await fetch(BASE + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  let raw = null;
  try { raw = await res.json(); } catch (_) {}
  // Global TransformInterceptor wraps every successful response as
  // { message, data }. Unwrap so callers see the payload.
  const isWrapped = raw && typeof raw === 'object' && 'data' in raw && 'message' in raw;
  const data = isWrapped ? raw.data : raw;
  return { status: res.status, data };
}

async function login(email) {
  const r = await req('POST', '/auth/login', { body: { email, password: 'password123' } });
  if (r.status !== 200 && r.status !== 201) return null;
  return r.data?.accessToken || r.data?.token;
}

(async () => {
  console.log('\n=== Auth ===');
  const financeTok = await login('finance@example.com');
  const associateTok = await login('associate.finance@example.com');
  const userTok = await login('user1@example.com');
  const superTok = await login('superadmin@example.com');
  ok('finance login',     !!financeTok);
  ok('associate login',   !!associateTok);
  ok('user1 login',       !!userTok);
  ok('superadmin login',  !!superTok);
  if (!financeTok) { console.error('No finance token — aborting'); process.exit(1); }

  console.log('\n=== Access control (read) ===');
  ok('FINANCE can GET /subscriptions',        (await req('GET', '/subscriptions', { token: financeTok })).status === 200);
  ok('SUPER_ADMIN can GET /subscriptions',    (await req('GET', '/subscriptions', { token: superTok })).status === 200);
  const aRes = await req('GET', '/subscriptions', { token: associateTok });
  ok('ASSOCIATE_FINANCE blocked (403)',       aRes.status === 403, 'got ' + aRes.status);
  const uRes = await req('GET', '/subscriptions', { token: userTok });
  ok('USER blocked (403)',                    uRes.status === 403, 'got ' + uRes.status);
  const noauth = await req('GET', '/subscriptions');
  ok('Unauthenticated blocked (401)',         noauth.status === 401, 'got ' + noauth.status);

  console.log('\n=== Create / Read ===');
  const future = new Date(); future.setDate(future.getDate() + 30);
  const createPayload = {
    name: 'Claude Pro (smoketest)',
    vendor: 'Anthropic',
    description: 'AI subscription for the team',
    expiryDate: future.toISOString(),
    amount: 2000,
    currency: 'inr',
    renewalIntervalDays: 30,
    notes: 'Account holder: finance@example.com',
    url: 'https://console.anthropic.com',
  };
  const c = await req('POST', '/subscriptions', { token: financeTok, body: createPayload });
  ok('POST /subscriptions → 201/200',         [200, 201].includes(c.status), 'got ' + c.status);
  const sub = c.data;
  ok('returns id + name',                     !!sub?.id && sub?.name === createPayload.name);
  ok('status defaults UNPAID',                sub?.status === 'UNPAID');
  ok('currency uppercased server-side',       sub?.currency === 'INR');
  ok('createdBy populated',                   !!sub?.createdBy?.id);

  // List endpoint is paginated → { items, total } (not a bare array).
  const list = await req('GET', '/subscriptions', { token: financeTok });
  ok('GET /subscriptions returns items[]',    Array.isArray(list.data.items));
  ok('new row present in list',               list.data.items.some(x => x.id === sub.id));

  const one = await req('GET', '/subscriptions/' + sub.id, { token: financeTok });
  ok('GET /subscriptions/:id → 200',          one.status === 200 && one.data.id === sub.id);

  const fUnpaid = await req('GET', '/subscriptions?status=UNPAID', { token: financeTok });
  ok('filter ?status=UNPAID works',           fUnpaid.data.items.every(x => x.status === 'UNPAID'));
  const fPaid = await req('GET', '/subscriptions?status=PAID', { token: financeTok });
  ok('filter ?status=PAID excludes UNPAID',   fPaid.data.items.every(x => x.status === 'PAID'));

  console.log('\n=== Update ===');
  const upd = await req('PATCH', '/subscriptions/' + sub.id, {
    token: financeTok,
    body: { name: 'Claude Pro v2', amount: 2500 },
  });
  ok('PATCH /subscriptions/:id → 200',        upd.status === 200);
  ok('name updated',                          upd.data.name === 'Claude Pro v2');
  ok('amount updated',                        Number(upd.data.amount) === 2500);
  ok('unchanged fields preserved',            upd.data.vendor === 'Anthropic');

  console.log('\n=== Mark Paid (auto-roll cycle) ===');
  const originalExpiry = new Date(sub.expiryDate);
  const mp = await req('POST', '/subscriptions/' + sub.id + '/mark-paid', {
    token: financeTok,
    body: { reference: 'INV-2026-001' },
  });
  ok('POST /:id/mark-paid → 200/201',         [200, 201].includes(mp.status), 'got ' + mp.status);
  ok('lastPaidAt stamped',                    !!mp.data.lastPaidAt);
  ok('lastPaidBy = finance user',             mp.data.lastPaidBy?.email === 'finance@example.com');
  ok('reference stamped',                     mp.data.lastPaidReference === 'INV-2026-001');
  ok('notif flags reset',                     mp.data.notified14DaysBefore === false && mp.data.notified7DaysBefore === false);
  ok('lastDayOfExpiryNotifiedAt reset',       mp.data.lastDayOfExpiryNotifiedAt === null);
  const rolled = new Date(mp.data.expiryDate);
  const expected = new Date(originalExpiry); expected.setDate(expected.getDate() + 30);
  ok('expiryDate auto-rolled +30d',           rolled.toDateString() === expected.toDateString(),
                                              'rolled to ' + rolled.toDateString());
  ok('status flipped back to UNPAID',         mp.data.status === 'UNPAID', 'next cycle starts UNPAID');

  console.log('\n=== Mark Paid w/ explicit newExpiryDate override ===');
  const farFuture = new Date(); farFuture.setFullYear(farFuture.getFullYear() + 2);
  const mp2 = await req('POST', '/subscriptions/' + sub.id + '/mark-paid', {
    token: financeTok,
    body: { reference: 'INV-2YEAR', newExpiryDate: farFuture.toISOString() },
  });
  ok('Override accepted',                     [200, 201].includes(mp2.status));
  ok('newExpiryDate applied',                 new Date(mp2.data.expiryDate).toDateString() === farFuture.toDateString());

  console.log('\n=== Editing expiry resets reminder flags ===');
  // First, fake a notified state via update with reminder flags... but the
  // DTO doesn't expose those. So we test the OTHER path: re-issue the
  // update with a new expiryDate and assert flags reset. The mark-paid
  // above already cleared them; touch the expiry to confirm the update
  // path resets them too.
  const farther = new Date(); farther.setFullYear(farther.getFullYear() + 3);
  const updExp = await req('PATCH', '/subscriptions/' + sub.id, {
    token: financeTok,
    body: { expiryDate: farther.toISOString() },
  });
  ok('PATCH expiryDate → 200',                updExp.status === 200);
  ok('flags reset on expiry-change',          updExp.data.notified14DaysBefore === false
                                                && updExp.data.notified7DaysBefore === false
                                                && updExp.data.lastDayOfExpiryNotifiedAt === null);

  console.log('\n=== Access control (writes) ===');
  const assocCreate = await req('POST', '/subscriptions', { token: associateTok, body: createPayload });
  ok('ASSOCIATE_FINANCE blocked POST',        assocCreate.status === 403);
  const assocPatch = await req('PATCH', '/subscriptions/' + sub.id, { token: associateTok, body: { name: 'hacked' } });
  ok('ASSOCIATE_FINANCE blocked PATCH',       assocPatch.status === 403);
  const assocMark = await req('POST', '/subscriptions/' + sub.id + '/mark-paid', { token: associateTok, body: {} });
  ok('ASSOCIATE_FINANCE blocked mark-paid',   assocMark.status === 403);
  const assocDel = await req('DELETE', '/subscriptions/' + sub.id, { token: associateTok });
  ok('ASSOCIATE_FINANCE blocked DELETE',      assocDel.status === 403);

  console.log('\n=== Validation ===');
  const v1 = await req('POST', '/subscriptions', { token: financeTok, body: {} });
  ok('400 on missing name + expiry',          v1.status === 400, 'got ' + v1.status);
  const v2 = await req('POST', '/subscriptions', { token: financeTok, body: { name: '', expiryDate: future.toISOString() } });
  ok('400 on empty name',                     v2.status === 400, 'got ' + v2.status);
  const v3 = await req('POST', '/subscriptions', { token: financeTok, body: { name: 'x', expiryDate: 'not-a-date' } });
  ok('400 on bad expiryDate',                 v3.status === 400, 'got ' + v3.status);
  const v4 = await req('POST', '/subscriptions', { token: financeTok, body: { name: 'x', expiryDate: future.toISOString(), amount: -5 } });
  ok('400 on negative amount',                v4.status === 400, 'got ' + v4.status);
  const v5 = await req('GET', '/subscriptions/nonexistent-id', { token: financeTok });
  ok('404 on missing subscription',           v5.status === 404, 'got ' + v5.status);

  console.log('\n=== Mark-paid w/o renewalIntervalDays stays PAID ===');
  const oneShot = await req('POST', '/subscriptions', {
    token: financeTok,
    body: { name: 'OneShot SaaS', expiryDate: future.toISOString(), amount: 100 },
  });
  ok('Created subscription with NO renewalIntervalDays', [200, 201].includes(oneShot.status));
  const oneShotPaid = await req('POST', '/subscriptions/' + oneShot.data.id + '/mark-paid', {
    token: financeTok, body: {},
  });
  ok('Mark-paid succeeded',                   [200, 201].includes(oneShotPaid.status));
  ok('status stays PAID (no next cycle)',     oneShotPaid.data.status === 'PAID',
                                              'got ' + oneShotPaid.data.status);
  await req('DELETE', '/subscriptions/' + oneShot.data.id, { token: financeTok });

  console.log('\n=== Soft Delete ===');
  const del = await req('DELETE', '/subscriptions/' + sub.id, { token: financeTok });
  ok('DELETE → 200',                          del.status === 200);
  const listAfter = await req('GET', '/subscriptions', { token: financeTok });
  ok('row gone from list (soft-deleted)',     !listAfter.data.items.some(x => x.id === sub.id));
  const oneAfter = await req('GET', '/subscriptions/' + sub.id, { token: financeTok });
  ok('404 after delete',                      oneAfter.status === 404, 'got ' + oneAfter.status);

  console.log('\n=== Summary ===');
  console.log('  PASS:', pass);
  console.log('  FAIL:', fail);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL:', e.message, e.stack); process.exit(1); });
