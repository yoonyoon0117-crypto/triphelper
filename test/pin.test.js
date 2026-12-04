'use strict';
/**
 * 여행별 4자리 입장 비밀번호(PIN) 테스트
 *   · 여행마다 따로 잠그고, 한 브라우저에서 여러 여행을 각자 비밀번호로 연다
 *   · 목록에는 "이 기기에서 열 수 있는 여행"만 보인다(잠긴 여행은 숨김)
 *   · 예전(v21 이하) 전역 pin.json 비밀번호·토큰은 가장 먼저 만든 여행 하나만 연다
 *   node --test test/pin.test.js
 *
 * 주의: 실제 사용하는 비밀번호는 절대 여기에 쓰지 않는다(테스트 전용 임의 숫자만).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { JsonStore } = require('../lib/store');
const { createApp } = require('../server');
const { seedTrip } = require('../lib/trips');
const { TripPinAuth, migrateLegacyPin, hashPin, newSalt, TOKEN_TTL_MS } = require('../lib/pin');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'trip-pin-test-'));
const DATA_DIR = path.join(tmpRoot, 'data');
const PIN_A = '4271'; // 테스트 전용
const PIN_B = '9083'; // 테스트 전용

let server;
let base;
let auth;
let store;

async function bootApp() {
  store = new JsonStore(DATA_DIR);
  await store.load();
  await store.write((state) => { state.trips.push(seedTrip()); });
  auth = new TripPinAuth({ dataDir: DATA_DIR });
  const app = createApp(store, { pin: auth, rateLookup: async () => ({ rate: 1500, quotedRate: 1500, baseUnit: 1, quotedAt: null }) });
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
}

test.before(bootApp);
test.after(() => { if (server) server.close(); });

async function call(pathname, { method = 'GET', body, token, cookie } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers['X-Trip-Pin-Token'] = token;
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(base + pathname, {
    method,
    headers: Object.keys(headers).length ? headers : undefined,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, res };
}

/** 예전 전역 PinGate 와 똑같은 서명의 p1 토큰(그 시절 이미 잠금을 푼 기기를 흉내 낸다) */
function legacyToken(pin, salt, hash) {
  const secret = crypto.createHash('sha256').update(`trip-helper-pin-v1|file:${salt}:${hash}`).digest();
  const now = Date.now();
  const payload = Buffer.from(JSON.stringify({ v: 1, iat: now, exp: now + 10 * 24 * 3600 * 1000 })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest().toString('base64url');
  return `p1.${payload}.${sig}`;
}

async function newTripViaApi(body) {
  const r = await call('/api/trips', { method: 'POST', body });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r;
}

test('1. 여행 생성 — 4자리 PIN 을 정하면 바로 잠기고, 만든 사람은 열린 상태로 들어간다', async () => {
  const bad = await call('/api/trips', { method: 'POST', body: { name: '형식 오류 여행', pin: '12' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.data.code, 'PIN_FORMAT');

  const created = await newTripViaApi({ name: '잠근 여행 A', pin: PIN_A, startDate: '2027-02-01', endDate: '2027-02-03' });
  assert.equal(created.data.locked, true);
  assert.equal(created.data.unlocked, true);
  assert.match(created.data.token, /^t1\./);
  assert.match(created.res.headers.get('set-cookie'), /trip_pin=t1\./);
  assert.match(created.res.headers.get('set-cookie'), /HttpOnly/);
  assert.match(created.res.headers.get('set-cookie'), /SameSite=Lax/);
  // 90일 동안 다시 묻지 않는다
  const maxAge = Number((created.res.headers.get('set-cookie').match(/Max-Age=(\d+)/) || [])[1]);
  assert.equal(maxAge, Math.floor(TOKEN_TTL_MS / 1000));
  assert.equal(maxAge, 90 * 24 * 3600, 'Max-Age 90일');

  // 응답에는 해시·솔트가 절대 없다
  const raw = JSON.stringify(created.data);
  assert.ok(!raw.includes('pinHash') && !raw.includes('pinSalt'), 'pinHash/pinSalt 미노출');

  // 만든 사람의 토큰으로는 바로 열린다
  const mine = await call(`/api/trips/${created.data.id}`, { token: created.data.token });
  assert.equal(mine.status, 200);
  assert.equal(mine.data.name, '잠근 여행 A');
  assert.equal(mine.data.locked, true);
});

test('2. 목록 — 잠긴 여행은 그 여행을 연 사람에게만 보인다 (fresh 사용자는 빈 목록)', async () => {
  const fresh = await call('/api/trips');
  assert.equal(fresh.status, 200, '목록 자체는 잠금 화면 없이 열린다');
  const names = fresh.data.trips.map((t) => t.name);
  assert.ok(!names.includes('잠근 여행 A'), '잠긴 여행은 fresh 사용자 목록에 없다');
  assert.ok(names.includes('🇪🇸 스페인 마드리드 · 바르셀로나'), 'PIN 없는 여행은 보인다');

  const listA = await store.snapshot().trips.find((t) => t.name === '잠근 여행 A');
  assert.ok(!('pinHash' in (fresh.data.trips[0] || {})), '목록에도 해시가 없다');
  assert.ok(listA.pinHash, '서버에는 해시가 저장돼 있다');
});

test('3. 잠긴 여행은 초대 코드로도 401 — 다만 어느 여행인지(이름·기간)는 알려 준다', async () => {
  const trip = store.snapshot().trips.find((t) => t.name === '잠근 여행 A');
  const data = await call(`/api/trips/${trip.code}`);
  assert.equal(data.status, 401);
  assert.equal(data.data.code, 'PIN_REQUIRED');
  assert.equal(data.data.tripId, trip.id);
  assert.equal(data.data.trip.name, '잠근 여행 A');
  assert.equal(data.data.trip.code, trip.code);
  assert.equal(data.data.trip.startDate, '2027-02-01');

  const status = await call(`/api/trips/${trip.code}/pin/status`);
  assert.equal(status.status, 200);
  assert.deepEqual({ locked: status.data.locked, unlocked: status.data.unlocked }, { locked: true, unlocked: false });
  assert.equal(status.data.trip.name, '잠근 여행 A');

  // 지출·일정·사진·삭제도 모두 401
  for (const p of ['', '/poll', '/participants', '/owners-not-real']) {
    const r = await call(`/api/trips/${trip.code}${p}`);
    assert.equal(r.status, 401, `${p} → 401`);
  }
  assert.equal((await call(`/api/trips/${trip.code}`, { method: 'DELETE' })).status, 401);
  assert.equal((await call(`/api/trips/${trip.code}/itinerary`, { method: 'POST', body: { place: '몰래' } })).status, 401);
  assert.equal((await call(`/api/trips/${trip.code}/itinerary/parse`, { method: 'POST', body: { text: 'Day 1 10:00 공원' } })).status, 401);
});

test('4. 잘못된 PIN 401, 맞으면 토큰·쿠키로 열리고 목록에도 들어온다', async () => {
  const trip = store.snapshot().trips.find((t) => t.name === '잠근 여행 A');
  const wrong = await call(`/api/trips/${trip.id}/pin/verify`, { method: 'POST', body: { pin: '0000' } });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.data.error, '비밀번호가 맞지 않아요.');

  const right = await call(`/api/trips/${trip.id}/pin/verify`, { method: 'POST', body: { pin: PIN_A } });
  assert.equal(right.status, 200);
  const token = right.data.token;
  assert.ok(token && token.startsWith('t1.'));
  assert.match(right.res.headers.get('set-cookie'), /trip_pin=/);
  assert.equal(Number((right.res.headers.get('set-cookie').match(/Max-Age=(\d+)/) || [])[1]), 90 * 24 * 3600);

  assert.equal((await call(`/api/trips/${trip.id}`, { token })).status, 200, '헤더 토큰');
  assert.equal((await call(`/api/trips/${trip.id}`, { cookie: `trip_pin=${token}` })).status, 200, 'HttpOnly 쿠키');
  assert.equal((await call(`/api/trips/${trip.id}`, { token: `${token}x` })).status, 401, '변조 토큰');
  assert.equal((await call(`/api/trips/${trip.id}`, { token: 'p1.abc.def' })).status, 401);

  const list = await call('/api/trips', { token });
  assert.ok(list.data.trips.map((t) => t.name).includes('잠근 여행 A'), '연 뒤에는 목록에 보인다');
});

test('5. 한 토큰에 여러 여행 — A 를 풀어도 B 는 잠겨 있고, B 도 풀면 둘 다 열린다', async () => {
  const a = store.snapshot().trips.find((t) => t.name === '잠근 여행 A');
  const b = await newTripViaApi({ name: '잠근 여행 B', pin: PIN_B, startDate: '2027-03-01', endDate: '2027-03-02' });

  const tokenA = (await call(`/api/trips/${a.id}/pin/verify`, { method: 'POST', body: { pin: PIN_A } })).data.token;
  assert.equal((await call(`/api/trips/${a.id}`, { token: tokenA })).status, 200);
  assert.equal((await call(`/api/trips/${b.data.id}`, { token: tokenA })).status, 401, 'A 토큰으로 B 는 못 연다');
  assert.equal((await call(`/api/trips/${b.data.id}/poll`, { token: tokenA })).status, 401);
  const listWithA = await call('/api/trips', { token: tokenA });
  assert.ok(listWithA.data.trips.some((t) => t.id === a.id));
  assert.ok(!listWithA.data.trips.some((t) => t.id === b.data.id), 'B 는 아직 목록에 없다');

  // 같은 브라우저에서 B 도 풀면 토큰 하나에 두 여행이 함께 담긴다
  const verifiedB = await call(`/api/trips/${b.data.id}/pin/verify`, { method: 'POST', body: { pin: PIN_B }, token: tokenA });
  assert.equal(verifiedB.status, 200);
  const both = verifiedB.data.token;
  assert.notEqual(both, tokenA);
  assert.equal((await call(`/api/trips/${a.id}`, { token: both })).status, 200, 'A 유지');
  assert.equal((await call(`/api/trips/${b.data.id}`, { token: both })).status, 200, 'B 열림');
  const listBoth = await call('/api/trips', { token: both });
  assert.ok(listBoth.data.trips.some((t) => t.id === a.id) && listBoth.data.trips.some((t) => t.id === b.data.id));

  // 다른 사람(fresh)에게는 둘 다 보이지 않는다
  const fresh = await call('/api/trips');
  assert.ok(!fresh.data.trips.some((t) => t.id === a.id || t.id === b.data.id));
});

test('6. 비밀번호 없는 여행에 설정 — 설정 전에는 목록에 보이고, 설정하면 그 기기에서만 보인다', async () => {
  const open = await newTripViaApi({ name: '비번 없는 여행', startDate: '2027-04-01', endDate: '2027-04-02' });
  assert.equal(open.data.locked, false);
  assert.equal(open.data.token, null, '비번이 없으면 토큰도 없다');

  const freshList = await call('/api/trips');
  assert.ok(freshList.data.trips.some((t) => t.id === open.data.id), '비번 없는 여행은 누구나 목록에서 본다');
  assert.equal((await call(`/api/trips/${open.data.id}`)).status, 200, '비번 없는 여행은 바로 열린다');

  assert.equal((await call(`/api/trips/${open.data.id}/pin/setup`, { method: 'POST', body: { pin: '12' } })).status, 400);
  const setup = await call(`/api/trips/${open.data.id}/pin/setup`, { method: 'POST', body: { pin: PIN_A } });
  assert.equal(setup.status, 200);
  assert.equal(setup.data.locked, true);
  assert.ok(setup.data.token);
  assert.equal(Number((setup.res.headers.get('set-cookie').match(/Max-Age=(\d+)/) || [])[1]), 90 * 24 * 3600);

  // 설정한 기기에서는 목록에 그대로, 다른 사람에게는 사라진다
  assert.ok((await call('/api/trips', { token: setup.data.token })).data.trips.some((t) => t.id === open.data.id));
  assert.ok(!(await call('/api/trips')).data.trips.some((t) => t.id === open.data.id));
  assert.equal((await call(`/api/trips/${open.data.id}`)).status, 401);

  // 이미 설정된 여행은 다시 설정할 수 없다 (덮어쓰기 방지)
  const again = await call(`/api/trips/${open.data.id}/pin/setup`, { method: 'POST', body: { pin: PIN_B } });
  assert.equal(again.status, 409);
  assert.equal(again.data.code, 'PIN_ALREADY_SET');
});

test('7. 비밀번호 변경 — 현재 PIN 확인, 바꾸면 그 여행의 예전 토큰만 무효', async () => {
  const a = store.snapshot().trips.find((t) => t.name === '잠근 여행 A');
  const b = store.snapshot().trips.find((t) => t.name === '잠근 여행 B');
  const oldToken = (await call(`/api/trips/${a.id}/pin/verify`, { method: 'POST', body: { pin: PIN_A }, token: (await call(`/api/trips/${b.id}/pin/verify`, { method: 'POST', body: { pin: PIN_B } })).data.token })).data.token;
  assert.equal((await call(`/api/trips/${a.id}`, { token: oldToken })).status, 200);
  assert.equal((await call(`/api/trips/${b.id}`, { token: oldToken })).status, 200, 'B 도 열려 있다');

  const wrong = await call(`/api/trips/${a.id}/pin/change`, { method: 'POST', body: { currentPin: '0000', pin: PIN_B } });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.data.code, 'PIN_WRONG');

  const changed = await call(`/api/trips/${a.id}/pin/change`, { method: 'POST', body: { currentPin: PIN_A, pin: '7753' } });
  assert.equal(changed.status, 200);
  const newToken = changed.data.token;
  assert.equal((await call(`/api/trips/${a.id}`, { token: newToken })).status, 200);
  assert.equal((await call(`/api/trips/${a.id}`, { token: oldToken })).status, 401, 'A 의 예전 토큰은 무효');
  assert.equal((await call(`/api/trips/${b.id}`, { token: oldToken })).status, 200, 'B 는 그대로 열려 있다');
  assert.equal((await call(`/api/trips/${a.id}/pin/verify`, { method: 'POST', body: { pin: PIN_A } })).status, 401, '예전 PIN 불가');
  assert.equal((await call(`/api/trips/${a.id}/pin/verify`, { method: 'POST', body: { pin: '7753' } })).status, 200, '새 PIN 가능');

  const status = await call(`/api/trips/${a.id}/pin/status`, { token: newToken });
  assert.deepEqual({ locked: status.data.locked, unlocked: status.data.unlocked }, { locked: true, unlocked: true });
});

test('8. 무차별 대입은 그 여행에 대해서만 잠시 막는다 (1분 10회 초과 → 429)', async () => {
  const target = await newTripViaApi({ name: '대입 테스트', pin: '1122', startDate: '2027-05-01', endDate: '2027-05-02' });
  const seen = [];
  for (let i = 0; i < 12; i++) {
    const r = await call(`/api/trips/${target.data.id}/pin/verify`, { method: 'POST', body: { pin: String(2000 + i) } });
    seen.push(r.status);
  }
  assert.ok(seen.includes(429), `연속 실패 뒤 429: ${seen.join(',')}`);
  const blocked = await call(`/api/trips/${target.data.id}/pin/verify`, { method: 'POST', body: { pin: '1122' } });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.res.headers.get('retry-after'), '60');

  // 다른 여행은 영향 없다
  const other = store.snapshot().trips.find((t) => t.name === '잠근 여행 B');
  assert.equal((await call(`/api/trips/${other.id}/pin/verify`, { method: 'POST', body: { pin: PIN_B } })).status, 200);
});

test('9. 예전 전역 pin.json — 가장 먼저 만든 여행 하나에만 옮기고, 그 여행의 예전 토큰만 계속 인정', async () => {
  const migRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'trip-pin-migrate-'));
  const migData = path.join(migRoot, 'data');
  const migStore = new JsonStore(migData);
  await migStore.load();
  const salt = newSalt();
  const hash = hashPin('6183', salt); // 테스트 전용 임의 숫자
  fs.mkdirSync(migData, { recursive: true });
  fs.writeFileSync(path.join(migData, 'pin.json'), JSON.stringify({ version: 1, salt, hash, updatedAt: new Date().toISOString() }));
  await migStore.write((state) => {
    const older = seedTrip();
    older.id = 'trp_old000001';
    older.code = 'OLD123';
    older.name = '옛 여행 (먼저 만든 여행)';
    older.createdAt = '2026-11-20T00:00:00.000Z';
    older.updatedAt = '2026-11-20T00:00:00.000Z';
    const newer = seedTrip();
    newer.id = 'trp_new000001';
    newer.code = 'NEW123';
    newer.name = '새로 만든 여행';
    newer.createdAt = '2026-12-01T00:00:00.000Z';
    newer.updatedAt = '2026-12-01T00:00:00.000Z';
    state.trips.push(newer, older); // 저장 순서와 무관하게 createdAt 이 빠른 여행으로
  });

  const result = await migrateLegacyPin({ store: migStore, dataDir: migData, envPin: '' });
  assert.equal(result.migrated, true);
  assert.equal(result.tripId, 'trp_old000001');

  const migrated = migStore.snapshot().trips.find((t) => t.id === 'trp_old000001');
  const untouched = migStore.snapshot().trips.find((t) => t.id === 'trp_new000001');
  assert.equal(migrated.pinHash, hash, '해시를 그대로 물려받는다');
  assert.equal(migrated.pinSalt, salt);
  assert.equal(migrated.pinVersion, 1);
  assert.equal(migrated.pinLegacy, true);
  assert.equal(untouched.pinHash, null, '나중에 만든 여행은 잠기지 않는다');
  assert.ok(!fs.existsSync(path.join(migData, 'pin.json')), 'pin.json 은 옮겨진다');
  assert.ok(fs.existsSync(path.join(migData, 'pin.json.migrated')), '원본은 .migrated 로 보관');

  // 다시 실행해도 같은 결과(멱등)
  const again = await migrateLegacyPin({ store: migStore, dataDir: migData, envPin: '' });
  assert.equal(again.migrated, false);

  // 같은 서버로 앱을 띄워 예전 토큰(p1.) 동작 확인
  const migAuth = new TripPinAuth({ dataDir: migData });
  const app = createApp(migStore, { pin: migAuth, rateLookup: async () => ({ rate: 1500, quotedRate: 1500, baseUnit: 1, quotedAt: null }) });
  const migServer = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const mbase = `http://127.0.0.1:${migServer.address().port}`;
  const req = async (p, opts = {}) => {
    const headers = {};
    if (opts.token) headers['X-Trip-Pin-Token'] = opts.token;
    if (opts.cookie) headers.Cookie = opts.cookie;
    const res = await fetch(mbase + p, { headers: Object.keys(headers).length ? headers : undefined });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  try {
    const legacy = legacyToken('6183', salt, hash);
    // 예전에 잠금을 푼 기기: 비밀번호를 다시 넣지 않아도 첫 여행이 열린다
    assert.equal((await req('/api/trips/OLD123', { token: legacy })).status, 200, '예전 토큰으로 첫 여행 열림');
    assert.equal((await req('/api/trips/OLD123', { cookie: `trip_pin=${legacy}` })).status, 200, '쿠키로도 열린다');

    // 나중에 만든 여행은 열려 있다(비밀번호를 옮기지 않았으므로)
    assert.equal((await req('/api/trips/NEW123', { token: legacy })).status, 200);

    // 그 여행에 비밀번호를 정하면 → 예전 토큰으로는 열 수 없다
    const setupNew = await fetch(`${mbase}/api/trips/NEW123/pin/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Trip-Pin-Token': legacy },
      body: JSON.stringify({ pin: '5514' }),
    });
    assert.equal(setupNew.status, 200);
    const newToken = (await setupNew.json()).token;
    // 예전 토큰으로 열려 있던 첫 여행도 새 토큰에 함께 담겨 다시 묻지 않는다
    assert.equal((await req('/api/trips/OLD123', { token: newToken })).status, 200, '새 토큰에도 첫 여행이 남아 있다');
    assert.equal((await req('/api/trips/NEW123', { token: newToken })).status, 200, '방금 정한 여행도 열린다');
    assert.equal((await req('/api/trips/NEW123', { token: legacy })).status, 401, '예전 토큰으로 다른 잠긴 여행은 못 연다');
    assert.equal((await req('/api/trips/trp_new000001', { token: legacy })).status, 401, 'id 로도 못 연다');
    assert.equal((await req('/api/trips/NEW123', { cookie: `trip_pin=${legacy}` })).status, 401);

    // 예전 토큰 사용자의 목록: 옮겨진 첫 여행만 보이고, 다른 잠긴 여행은 없다
    const list = await req('/api/trips', { cookie: `trip_pin=${legacy}` });
    const codes = list.data.trips.map((t) => t.code);
    assert.ok(codes.includes('OLD123'));
    assert.ok(!codes.includes('NEW123'), '나중에 만든 잠긴 여행은 목록에 없다');
    // fresh 사용자에게는 옛 여행도 보이지 않는다
    const fresh = await req('/api/trips');
    assert.ok(!fresh.data.trips.some((t) => t.code === 'OLD123'));

    // 바뀐 토큰 변조는 무효
    assert.equal((await req('/api/trips/OLD123', { token: `${legacy}x` })).status, 401);

    // 그 여행의 비밀번호를 바꾸면 예전 토큰은 더 이상 통하지 않는다
    const changed = await fetch(`${mbase}/api/trips/OLD123/pin/change`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `trip_pin=${legacy}` },
      body: JSON.stringify({ currentPin: '6183', pin: '4826' }),
    });
    assert.equal(changed.status, 200);
    assert.equal((await req('/api/trips/OLD123', { token: legacy })).status, 401, '바뀐 뒤 예전 토큰 무효');
  } finally {
    migServer.close();
  }
});

test('10. 저장 파일에 평문 PIN 이 없다 (salt + scrypt 해시만)', async () => {
  const raw = fs.readFileSync(path.join(DATA_DIR, 'trips.json'), 'utf8');
  for (const pin of [PIN_A, PIN_B, '7753', '1122']) assert.ok(!raw.includes(`"${pin}"`), `평문 ${pin} 없음`);
  const saved = JSON.parse(raw).trips.find((t) => t.name === '잠근 여행 A');
  assert.match(saved.pinSalt, /^[0-9a-f]{32}$/);
  assert.match(saved.pinHash, /^[0-9a-f]{64}$/);
  const secretFile = path.join(DATA_DIR, 'pin-secret.json');
  assert.ok(fs.existsSync(secretFile), '토큰 비밀키는 따로 저장');
  assert.equal(fs.statSync(secretFile).mode & 0o777, 0o600);
});

test('11. 비밀번호 없는 여행은 change 가 400 (setup 먼저)', async () => {
  const open = await newTripViaApi({ name: '변경 불가 여행', startDate: '2027-06-01', endDate: '2027-06-02' });
  const r = await call(`/api/trips/${open.data.id}/pin/change`, { method: 'POST', body: { currentPin: '0000', pin: PIN_A } });
  assert.equal(r.status, 400);
  assert.equal(r.data.code, 'PIN_NOT_SET');
});
