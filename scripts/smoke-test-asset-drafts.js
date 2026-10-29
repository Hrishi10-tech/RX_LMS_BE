/**
 * Smoke-tests the new fixed-asset extensions:
 *   - asset-locations CRUD + read for all + write gated to SUPER/FINANCE
 *   - DRAFT proposal lifecycle (create → edit → submit → approve)
 *   - completeness gate on DRAFT → PENDING transition
 *   - drafts are private to proposer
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
  const res = await fetch(BASE + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  let raw = null; try { raw = await res.json(); } catch (_) {}
  const isWrapped = raw && typeof raw === 'object' && 'data' in raw && 'message' in raw;
  // For error responses, preserve the `message` field which sits at the top
  // level of the wrapper (not inside `data`, which is null for errors).
  const message = isWrapped ? raw.message : raw?.message;
  return { status: res.status, data: isWrapped ? raw.data : raw, message };
}

async function login(email) {
  const r = await req('POST', '/auth/login', { body: { email, password: 'password123' } });
  return r.data?.accessToken;
}

(async () => {
  console.log('\n=== Auth ===');
  const finance = await login('finance@example.com');
  const associate = await login('associate.finance@example.com');
  const user1 = await login('user1@example.com');
  ok('finance login', !!finance);
  ok('associate finance login', !!associate);
  ok('user1 login', !!user1);

  console.log('\n=== asset-locations: read open to all ===');
  const fList = await req('GET', '/asset-locations', { token: finance });
  ok('FINANCE reads /asset-locations',         fList.status === 200 && Array.isArray(fList.data), 'rows: ' + (fList.data?.length ?? 0));
  const aList = await req('GET', '/asset-locations', { token: associate });
  ok('ASSOCIATE_FINANCE reads /asset-locations', aList.status === 200);
  const uList = await req('GET', '/asset-locations', { token: user1 });
  ok('USER reads /asset-locations',            uList.status === 200);

  console.log('\n=== asset-locations: write gated to SUPER/FINANCE ===');
  const created = await req('POST', '/asset-locations', { token: finance, body: { name: '__smoke_corridor_' + Date.now() } });
  ok('FINANCE creates location',               [200, 201].includes(created.status), 'got ' + created.status);
  const newLocId = created.data?.id;
  ok('returned id',                            !!newLocId);

  const userCreate = await req('POST', '/asset-locations', { token: user1, body: { name: 'hacked_' + Date.now() } });
  ok('USER blocked from creating',             userCreate.status === 403, 'got ' + userCreate.status);
  const assocCreate = await req('POST', '/asset-locations', { token: associate, body: { name: 'hacked2_' + Date.now() } });
  ok('ASSOCIATE_FINANCE blocked from creating', assocCreate.status === 403, 'got ' + assocCreate.status);

  console.log('\n=== DRAFT lifecycle ===');
  // Associate Finance saves a partial draft.
  const draftCreate = await req('POST', '/fixed-assets/approvals', {
    token: associate,
    body: {
      proposalType: 'CREATE',
      proposedChanges: { name: 'Smoke Test Asset', category: 'MACHINERIES' },
      status: 'DRAFT',
    },
  });
  ok('Associate Finance creates DRAFT',        [200, 201].includes(draftCreate.status), 'got ' + draftCreate.status);
  const draftId = draftCreate.data?.id;
  ok('Draft has DRAFT status',                 draftCreate.data?.status === 'DRAFT', 'got ' + draftCreate.data?.status);

  // Drafts are PRIVATE — finance shouldn't see this in their queue.
  const financeQueue = await req('GET', '/fixed-assets/approvals?status=PENDING', { token: finance });
  const financeSeesDraft = (financeQueue.data || []).some(p => p.id === draftId);
  ok('FINANCE does NOT see the draft in PENDING queue', !financeSeesDraft);

  const financeDraftQuery = await req('GET', '/fixed-assets/approvals?status=DRAFT', { token: finance });
  const financeAlsoNotSeeing = (financeDraftQuery.data || []).some(p => p.id === draftId);
  ok('FINANCE cannot see another user\'s drafts even with ?status=DRAFT', !financeAlsoNotSeeing);

  // Proposer sees their own draft.
  const myDrafts = await req('GET', '/fixed-assets/approvals?status=DRAFT', { token: associate });
  const ownSees = (myDrafts.data || []).some(p => p.id === draftId);
  ok('Proposer sees own draft',                ownSees);

  console.log('\n=== Edit draft ===');
  const draftEdit = await req('PATCH', '/fixed-assets/approvals/' + draftId, {
    token: associate,
    body: { proposedChanges: { name: 'Smoke Test Asset (edited)', category: 'MACHINERIES', condition: 'WORKING' } },
  });
  ok('PATCH draft → 200',                      draftEdit.status === 200);
  ok('name updated in draft',                  draftEdit.data?.proposedChanges?.name === 'Smoke Test Asset (edited)');

  // Other user cannot edit
  const otherEdit = await req('PATCH', '/fixed-assets/approvals/' + draftId, {
    token: user1,
    body: { proposedChanges: { name: 'hacked' } },
  });
  ok('Other user cannot edit',                 otherEdit.status === 403, 'got ' + otherEdit.status);

  console.log('\n=== Submit incomplete draft → 400 ===');
  const submitBad = await req('POST', '/fixed-assets/approvals/' + draftId + '/submit', { token: associate });
  ok('Incomplete submit rejected (400)',       submitBad.status === 400, 'got ' + submitBad.status);
  ok('Error mentions missing field',           (submitBad.message || '').toLowerCase().includes('missing'), 'msg: ' + (submitBad.message || '').slice(0, 80));

  console.log('\n=== Fill in + submit ===');
  // Find a department + company id for the full payload. Bootstrap any
  // missing fixture data so the smoke test is self-contained.
  const depts = await req('GET', '/departments', { token: associate });
  const deptId = depts.data?.[0]?.id;
  ok('has department to use', !!deptId);

  let companies = await req('GET', '/companies', { token: associate });
  let companyId = companies.data?.[0]?.id;
  if (!companyId) {
    // Try to bootstrap one with FINANCE creds (Company write is FINANCE+).
    const createCompany = await req('POST', '/companies', {
      token: finance,
      body: { name: '__smoke_company_' + Date.now(), isOwn: true },
    });
    companyId = createCompany.data?.id;
  }
  ok('has company to use',    !!companyId);

  const completePayload = {
    name: 'Smoke Test Asset (complete)',
    category: 'MACHINERIES',
    condition: 'WORKING',
    departmentId: deptId,
    location: 'Smoke test location',
    custodianLabel: 'Common / General',
    assetType: 'TANGIBLE',
    companyId: companyId,
    ownership: 'OWNED',
    purchaseValue: 5000,
    currentValue: 4500,
    purchaseDate: new Date().toISOString().slice(0, 10),
    warrantyExpiresAt: new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10),
    nextMaintenanceDueAt: new Date(Date.now() + 90 * 86400000).toISOString().slice(0, 10),
    maintenanceIntervalDays: 90,
  };
  await req('PATCH', '/fixed-assets/approvals/' + draftId, { token: associate, body: { proposedChanges: completePayload } });
  const submitOk = await req('POST', '/fixed-assets/approvals/' + draftId + '/submit', { token: associate });
  ok('Complete submit → 200/201',              [200, 201].includes(submitOk.status), 'got ' + submitOk.status);
  ok('status flipped to PENDING',              submitOk.data?.status === 'PENDING', 'got ' + submitOk.data?.status);

  // After submit, FINANCE should see it.
  const financeQueueAfter = await req('GET', '/fixed-assets/approvals?status=PENDING', { token: finance });
  const finSees = (financeQueueAfter.data || []).some(p => p.id === draftId);
  ok('FINANCE sees the proposal after submission', finSees);

  console.log('\n=== Approve → asset materializes ===');
  const approve = await req('POST', '/fixed-assets/approvals/' + draftId + '/approve', { token: finance, body: { comment: 'lgtm' } });
  ok('Approve → 200/201',                      [200, 201].includes(approve.status), 'got ' + approve.status);
  ok('status = APPROVED',                      approve.data?.status === 'APPROVED');

  console.log('\n=== Cleanup ===');
  const { PrismaClient } = require('@prisma/client');
  const p = new PrismaClient();
  // Approved proposals don't get deleted (audit), but the asset created by it should exist.
  const asset = await p.fixedAsset.findFirst({ where: { name: { contains: 'complete' } }, orderBy: { createdAt: 'desc' } });
  ok('Asset row was created by the approval', !!asset, asset?.assetTag);
  if (asset) {
    ok('custodianLabel saved on asset',        asset.custodianLabel === 'Common / General');
    ok('purchaseValue saved',                  Number(asset.purchaseValue) === 5000);
    ok('maintenance flags initialized fresh',  asset.notifiedMaintenance14DaysBefore === false && asset.notifiedMaintenance7DaysBefore === false);
    // Cleanup
    await p.fixedAsset.delete({ where: { id: asset.id } }).catch(() => {});
  }
  await p.fixedAssetApproval.delete({ where: { id: draftId } }).catch(() => {});
  if (newLocId) await p.assetLocation.delete({ where: { id: newLocId } }).catch(() => {});
  await p.$disconnect();

  console.log('\n=== Summary ===');
  console.log('  PASS:', pass);
  console.log('  FAIL:', fail);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL:', e); process.exit(1); });
