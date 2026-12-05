'use strict';
/**
 * API 통합 테스트 — 실제 서버를 임시 데이터 폴더로 띄워 검사합니다.
 *   node --test test/api.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { JsonStore } = require('../lib/store');
const { createApp } = require('../server');
const { seedTrip, toClient } = require('../lib/trips');
const { RateLookupError } = require('../lib/rates');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trip-helper-test-'));
const store = new JsonStore(path.join(dir, 'data'));
let server;
let base;

// 환율 조회는 테스트에서 네이버 대신 고정 응답을 쓴다(외부 네트워크 없이 검사).
const rateCalls = [];
const fakeRateLookup = async (currency) => {
  rateCalls.push(currency);
  if (currency === 'EUR') {
    return { currency, rate: 1472.27, quotedRate: 1472.27, baseUnit: 1, quotedAt: '2026-11-25T10:44:33+09:00', bank: '하나은행' };
  }
  if (currency === 'JPY') {
    return { currency, rate: 8.4335, quotedRate: 843.35, baseUnit: 100, quotedAt: '2026-11-25T10:44:33+09:00', bank: '하나은행' };
  }
  throw new RateLookupError('네이버에 연결하지 못했어요.');
};

test.before(async () => {
  await store.load();
  await store.write((state) => { state.trips.push(seedTrip()); });
  const app = createApp(store, { rateLookup: fakeRateLookup });
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => {
  if (server) server.close();
});

async function call(pathname, { method = 'GET', body, headers } = {}) {
  const merged = { ...(headers || {}) };
  if (body) merged['Content-Type'] = 'application/json';
  const res = await fetch(base + pathname, {
    method,
    headers: Object.keys(merged).length ? merged : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, res };
}

async function newTrip(body) {
  const { status, data } = await call('/api/trips', { method: 'POST', body });
  assert.equal(status, 201);
  return data;
}

test('health / meta', async () => {
  const h = await call('/api/health');
  assert.equal(h.status, 200);
  assert.equal(h.data.ok, true);
  const m = await call('/api/meta');
  assert.ok(m.data.currencies.includes('EUR'));
  assert.deepEqual(m.data.splitModes.map((x) => x.id), ['even', 'headcount', 'adults', 'select', 'custom']);
});

test('네이버 환율 API — EUR/JPY 단위 환산과 오류 처리', async () => {
  // 소문자로 넣어도 통화 코드로 정규화
  const eur = await call('/api/exchange-rate?currency=eur');
  assert.equal(eur.status, 200);
  assert.equal(eur.data.ok, true);
  assert.equal(eur.data.currency, 'EUR');
  assert.equal(eur.data.rate, 1472.27, '1 EUR = 1,472.27원');
  assert.equal(eur.data.unitRate, 1472.27);
  assert.equal(eur.data.baseUnit, 1);
  assert.equal(eur.data.source, 'naver');
  assert.match(eur.data.fetchedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(eur.res.headers.get('cache-control'), 'no-store', '환율은 캐시하지 않는다');

  // JPY 는 네이버 100엔 고시를 1엔당으로 환산
  const jpy = await call('/api/exchange-rate?currency=JPY');
  assert.equal(jpy.status, 200);
  assert.equal(jpy.data.rate, 8.4335, '1 JPY = 8.4335원');
  assert.equal(jpy.data.unitRate, 843.35, '네이버 고시(100엔) 값도 함께');
  assert.equal(jpy.data.baseUnit, 100);

  // 지원하지 않는 통화는 400
  const bad = await call('/api/exchange-rate?currency=ABC');
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /지원하지 않는 통화/);
  assert.equal((await call('/api/exchange-rate')).status, 400, '통화 없이 호출하면 400');

  // 네이버 조회 실패는 502 + 친절한 안내
  const down = await call('/api/exchange-rate?currency=USD');
  assert.equal(down.status, 502);
  assert.equal(down.data.ok, false);
  assert.match(down.data.error, /네이버에서 환율을 불러오지 못했어요/);

  assert.deepEqual(rateCalls.slice(-4), ['EUR', 'JPY', 'USD'], `조회한 통화: ${rateCalls.join(',')}`);
});

test('기본 시드: 스페인 여행 · 두 가족이 준비되어 있다', async () => {
  const { data } = await call('/api/trips');
  assert.ok(data.trips.length >= 1);
  const seeded = data.trips.find((t) => t.name.includes('스페인'));
  assert.ok(seeded, '기본 여행이 있어야 한다');
  assert.deepEqual(seeded.participantNames, ['A가족', 'B가족']);
  assert.equal(seeded.localCurrency, 'EUR');
  assert.equal(seeded.exchangeRate, 1500);

  const full = await call(`/api/trips/${seeded.id}`);
  assert.equal(full.status, 200);
  assert.equal(full.data.participants.length, 2);
  assert.equal(full.data.participants[0].type, 'group');
  assert.equal(full.data.itinerary.length, 2);
  assert.deepEqual(full.data.expenses, [], '기본 시드에는 예시 지출이 없다');
  assert.equal(full.data.settlement.totalKrw, 0);
  assert.equal(full.data.settlement.transfers.length, 0, '지출이 없으면 송금도 없다');

  // 지출을 직접 넣으면 두 가족 정산이 계산된다
  const [a] = full.data.participants;
  const added = await call(`/api/trips/${seeded.id}/expenses`, {
    method: 'POST',
    body: { title: '숙소', amount: 180, currency: 'local', payerId: a.id, date: '2026-12-19', split: { mode: 'even' } },
  });
  assert.equal(added.status, 201);
  assert.equal(added.data.settlement.totalKrw, 270000);
  assert.equal(added.data.settlement.transfers.length, 1, '지출을 넣으면 두 가족 정산이 계산된다');
  const removed = await call(`/api/trips/${seeded.id}/expenses/${added.data.expenses[0].id}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  assert.equal(removed.data.expenses.length, 0, '검증 후 시드는 지출 0건으로 되돌린다');
});

test('공유 코드로 여행 조회 + /t/:code 페이지', async () => {
  const { data } = await call('/api/trips');
  const t = data.trips[0];
  const byCode = await call(`/api/trips/${t.code}`);
  assert.equal(byCode.status, 200);
  assert.equal(byCode.data.id, t.id);

  const page = await fetch(`${base}/t/${t.code}`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Trip helper/);
  assert.match(html, /apple-mobile-web-app-title/);
});

test('manifest 와 sw.js, 아이콘 제공', async () => {
  const man = await fetch(`${base}/manifest.webmanifest`);
  assert.equal(man.status, 200);
  const json = await man.json();
  assert.equal(json.name, 'Trip helper✈️');
  assert.equal(json.short_name, 'Trip helper✈️');

  const sw = await fetch(`${base}/sw.js`);
  assert.equal(sw.status, 200);

  for (const icon of ['/icons/icon-192.png', '/icons/icon-512.png', '/icons/apple-touch-icon.png']) {
    const r = await fetch(base + icon);
    assert.equal(r.status, 200, icon);
    assert.equal(r.headers.get('content-type'), 'image/png');
  }
});

test('친구 5명 여행 만들기 → 참여자 5명', async () => {
  const trip = await newTrip({
    name: '🇯🇵 오사카 친구 여행',
    subtitle: '우정 여행',
    startDate: '2027-01-10',
    endDate: '2027-01-13',
    localCurrency: 'JPY',
    exchangeRate: 9.2,
    template: 'friends',
    friendCount: 5,
  });
  assert.equal(trip.participants.length, 5);
  assert.deepEqual(trip.participants.map((p) => p.type), ['person', 'person', 'person', 'person', 'person']);
  assert.equal(trip.participants[0].name, '친구 1');
  assert.match(trip.code, /^[A-Z0-9]{5,6}$/);
  assert.deepEqual(trip.expenses, []);
});

test('지출 추가: 현지 통화 환산 + 균등 분담', async () => {
  const trip = await newTrip({
    name: '테스트 여행 A', startDate: '2027-02-01', endDate: '2027-02-03', localCurrency: 'EUR', exchangeRate: 1500, template: 'twoFamilies',
  });
  const [a, b] = trip.participants;
  const { status, data } = await call(`/api/trips/${trip.id}/expenses`, {
    method: 'POST',
    body: { title: '숙소', amount: 180, currency: 'local', payerId: a.id, date: '2027-02-01', split: { mode: 'even' } },
  });
  assert.equal(status, 201);
  assert.equal(data.settlement.totalKrw, 270000);
  assert.equal(data.settlement.participants.find((p) => p.id === a.id).burden, 135000);
  assert.equal(data.settlement.participants.find((p) => p.id === b.id).burden, 135000);
  assert.equal(data.settlement.transfers[0].from.id, b.id);
  assert.equal(data.settlement.transfers[0].to.id, a.id);
  assert.equal(data.settlement.transfers[0].amount, 135000);
  assert.equal(data.expenses[0].krw, 270000);
  assert.deepEqual(data.expenses[0].burden, { [a.id]: 135000, [b.id]: 135000 });
});

test('인원 비례 → 참여자 인원을 바꾸면 부담액이 즉시 재계산된다', async () => {
  const trip = await newTrip({
    name: '테스트 여행 B', startDate: '2027-03-01', endDate: '2027-03-03', localCurrency: 'KRW', exchangeRate: 1, template: 'twoFamilies',
  });
  const [a, b] = trip.participants;
  await call(`/api/trips/${trip.id}/expenses`, {
    method: 'POST',
    body: { title: '렌터카', amount: 280000, currency: 'base', payerId: b.id, date: '2027-03-01', split: { mode: 'headcount' } },
  });
  let full = (await call(`/api/trips/${trip.id}`)).data;
  const beforeA = full.settlement.participants.find((p) => p.id === a.id).burden;

  const patched = await call(`/api/trips/${trip.id}/participants/${a.id}`, { method: 'PATCH', body: { kids: 0 } });
  assert.equal(patched.status, 200);
  const afterA = patched.data.settlement.participants.find((p) => p.id === a.id).burden;
  assert.notEqual(beforeA, afterA);
  assert.equal(afterA, Math.round((280000 * 2) / 5));
  assert.equal(
    patched.data.settlement.participants.reduce((s, p) => s + p.burden, 0),
    280000
  );
});

test('참여자 호칭 변경이 정산·지출에 반영된다', async () => {
  const trip = await newTrip({
    name: '호칭 테스트', startDate: '2027-04-01', endDate: '2027-04-02', localCurrency: 'KRW', exchangeRate: 1, template: 'twoFamilies',
  });
  const [a, b] = trip.participants;
  await call(`/api/trips/${trip.id}/expenses`, {
    method: 'POST',
    body: { title: '식사', amount: 60000, currency: 'base', payerId: a.id, date: '2027-04-01', split: { mode: 'even' } },
  });
  const renamed = await call(`/api/trips/${trip.id}/participants/${a.id}`, { method: 'PATCH', body: { name: '김家' } });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.data.participants.find((p) => p.id === a.id).name, '김家');
  assert.ok(renamed.data.settlement.participants.some((p) => p.name === '김家'));
  assert.equal(renamed.data.settlement.transfers[0].to.name, '김家');
  assert.equal(renamed.data.expenses[0].payerId, a.id);

  const tripRenamed = await call(`/api/trips/${trip.id}/participants/${b.id}`, { method: 'PATCH', body: { name: '박家' } });
  assert.equal(tripRenamed.data.participants.map((p) => p.name).join(','), '김家,박家');
});

test('참여자 추가·삭제, 지출이 걸린 참여자는 409 후 이관', async () => {
  const trip = await newTrip({
    name: '이관 테스트', startDate: '2027-05-01', endDate: '2027-05-02', localCurrency: 'KRW', exchangeRate: 1, template: 'friends', friendCount: 3,
  });
  const added = await call(`/api/trips/${trip.id}/participants`, { method: 'POST', body: { name: '친구 4', type: 'person' } });
  assert.equal(added.status, 201);
  assert.equal(added.data.participants.length, 4);
  const [f1, f2, f3, f4] = added.data.participants;

  await call(`/api/trips/${trip.id}/expenses`, {
    method: 'POST',
    body: { title: '택시', amount: 40000, currency: 'base', payerId: f2.id, date: '2027-05-01', split: { mode: 'select', participantIds: [f2.id, f3.id] } },
  });

  const blocked = await call(`/api/trips/${trip.id}/participants/${f2.id}`, { method: 'DELETE' });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.code, 'PARTICIPANT_IN_USE');

  const moved = await call(`/api/trips/${trip.id}/participants/${f2.id}?reassignTo=${f4.id}`, { method: 'DELETE' });
  assert.equal(moved.status, 200);
  assert.equal(moved.data.participants.length, 3);
  assert.ok(!moved.data.participants.some((p) => p.id === f2.id));
  assert.equal(moved.data.expenses[0].payerId, f4.id);
  assert.ok(moved.data.expenses[0].split.participantIds.includes(f4.id));
  assert.equal(moved.data.settlement.participants.reduce((s, p) => s + p.burden, 0), 40000);
  assert.ok(f1 && f3);
});

test('참여자는 최소 2명 유지', async () => {
  const trip = await newTrip({ name: '최소 인원', startDate: '2027-06-01', endDate: '2027-06-02', template: 'twoFamilies' });
  const [a] = trip.participants;
  const res = await call(`/api/trips/${trip.id}/participants/${a.id}`, { method: 'DELETE' });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /최소 2명/);
});

test('지출 수정·삭제와 분담 방식 변경', async () => {
  const trip = await newTrip({ name: '수정 테스트', startDate: '2027-07-01', endDate: '2027-07-02', localCurrency: 'EUR', exchangeRate: 1400, template: 'twoFamilies' });
  const [a, b] = trip.participants;
  const created = await call(`/api/trips/${trip.id}/expenses`, {
    method: 'POST',
    body: { title: '커피', amount: 10, currency: 'local', payerId: a.id, date: '2027-07-01', split: { mode: 'even' } },
  });
  const exp = created.data.expenses[0];
  assert.equal(exp.krw, 14000);

  const patched = await call(`/api/trips/${trip.id}/expenses/${exp.id}`, {
    method: 'PATCH',
    body: { title: '커피와 케이크', amount: 20, split: { mode: 'custom', amounts: { [a.id]: 20000, [b.id]: 8000 } } },
  });
  assert.equal(patched.status, 200);
  const updated = patched.data.expenses[0];
  assert.equal(updated.title, '커피와 케이크');
  assert.equal(updated.krw, 28000);
  assert.deepEqual(updated.burden, { [a.id]: 20000, [b.id]: 8000 });

  const del = await call(`/api/trips/${trip.id}/expenses/${exp.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  assert.equal(del.data.expenses.length, 0);
  assert.equal(del.data.settlement.totalKrw, 0);
});

test('지출 검증 오류', async () => {
  const trip = await newTrip({ name: '검증 테스트', startDate: '2027-08-01', endDate: '2027-08-02', template: 'twoFamilies' });
  const [a] = trip.participants;
  const base = { title: 'x', amount: 1000, currency: 'base', payerId: a.id, date: '2027-08-01' };

  assert.equal((await call(`/api/trips/${trip.id}/expenses`, { method: 'POST', body: { ...base, amount: 0 } })).status, 400);
  assert.equal((await call(`/api/trips/${trip.id}/expenses`, { method: 'POST', body: { ...base, title: '' } })).status, 400);
  assert.equal((await call(`/api/trips/${trip.id}/expenses`, { method: 'POST', body: { ...base, payerId: 'nope' } })).status, 400);
  assert.equal((await call(`/api/trips/${trip.id}/expenses`, { method: 'POST', body: { ...base, date: '8/1' } })).status, 400);
  assert.equal((await call(`/api/trips/${trip.id}/expenses`, { method: 'POST', body: { ...base, split: { mode: 'select', participantIds: [] } } })).status, 400);
  assert.equal((await call(`/api/trips/${trip.id}/expenses`, { method: 'POST', body: { ...base, split: { mode: 'custom', amounts: {} } } })).status, 400);
});

test('환율 변경 시 현지 통화 지출이 다시 계산된다', async () => {
  const trip = await newTrip({ name: '환율 테스트', startDate: '2027-09-01', endDate: '2027-09-02', localCurrency: 'EUR', exchangeRate: 1500, template: 'twoFamilies' });
  const [a] = trip.participants;
  await call(`/api/trips/${trip.id}/expenses`, {
    method: 'POST',
    body: { title: '호텔', amount: 100, currency: 'local', payerId: a.id, date: '2027-09-01', split: { mode: 'even' } },
  });
  const patched = await call(`/api/trips/${trip.id}`, { method: 'PATCH', body: { exchangeRate: 1600 } });
  assert.equal(patched.status, 200);
  assert.equal(patched.data.settlement.totalKrw, 160000);
});

test('일정 CRUD + 구글지도 링크', async () => {
  const trip = await newTrip({ name: '일정 테스트', startDate: '2027-10-01', endDate: '2027-10-03', template: 'twoFamilies' });
  const created = await call(`/api/trips/${trip.id}/itinerary`, {
    method: 'POST',
    body: { day: 2, time: '09:30', place: '동네 미술관', region: '도쿄', memo: '예약 10:00', mapUrl: 'https://maps.app.goo.gl/example' },
  });
  assert.equal(created.status, 201);
  const item = created.data.itinerary[0];
  assert.equal(item.day, 2);
  assert.equal(item.time, '09:30');
  assert.equal(item.mapUrl, 'https://maps.app.goo.gl/example');

  const bad = await call(`/api/trips/${trip.id}/itinerary`, { method: 'POST', body: { day: 1, place: 'x', mapUrl: 'javascript:alert(1)' } });
  assert.equal(bad.status, 400);

  const badTime = await call(`/api/trips/${trip.id}/itinerary`, { method: 'POST', body: { day: 1, place: 'x', time: '25:00' } });
  assert.equal(badTime.status, 400);

  const patched = await call(`/api/trips/${trip.id}/itinerary/${item.id}`, { method: 'PATCH', body: { memo: '예약 10:30' } });
  assert.equal(patched.data.itinerary[0].memo, '예약 10:30');

  const del = await call(`/api/trips/${trip.id}/itinerary/${item.id}`, { method: 'DELETE' });
  assert.equal(del.data.itinerary.length, 0);
});

test('일정 텍스트 미리보기(/parse)와 한 번에 등록(/bulk)', async () => {
  const trip = await newTrip({ name: '붙여넣기 테스트', startDate: '2027-05-01', endDate: '2027-05-08', template: 'twoFamilies' });
  const text = [
    'ㅁ 5/2(일) 도쿄 : 하코네 근교여행',
    '  09:15 -> 10:05 도쿄 -> 하코네',
    '  10:30~12:00 호수 주변 산책',
    '    - 전망 광장으로 이동',
    '  19:00 저녁식사 @Kaze Shokudo (예약)',
  ].join('\n');

  const parsed = await call(`/api/trips/${trip.id}/itinerary/parse`, { method: 'POST', body: { text } });
  assert.equal(parsed.status, 200);
  assert.equal(parsed.data.ok, true);
  assert.ok(parsed.data.items.length >= 3, `파싱된 일정 ${parsed.data.items.length}개`);
  const train = parsed.data.items.find((i) => i.time === '09:15');
  assert.equal(train.day, 2, '5/2 → 2일차');
  assert.equal(train.place, '도쿄 → 하코네');
  const tour = parsed.data.items.find((i) => i.place === '호수 주변 산책');
  assert.equal(tour.time, '10:30');
  assert.match(tour.memo, /전망 광장/);
  assert.deepEqual(parsed.data.stats.days, [2]);

  // 빈 본문은 400 안내
  const empty = await call(`/api/trips/${trip.id}/itinerary/parse`, { method: 'POST', body: { text: '   ' } });
  assert.equal(empty.status, 400);

  // 기존 일정 뒤에 추가 (기본)
  const bulk = await call(`/api/trips/${trip.id}/itinerary/bulk`, { method: 'POST', body: { items: parsed.data.items } });
  assert.equal(bulk.status, 201);
  assert.equal(bulk.data.added, parsed.data.items.length);
  assert.equal(bulk.data.itinerary.length, parsed.data.items.length);
  assert.ok(bulk.data.itinerary.every((i) => i.id && i.createdAt), 'id·시각이 붙어 저장된다');
  assert.equal(bulk.data.itinerary[0].day, 2);

  const again = await call(`/api/trips/${trip.id}/itinerary/bulk`, {
    method: 'POST',
    body: { items: [{ day: 1, time: '08:00', place: '아침 식사' }] },
  });
  assert.equal(again.data.itinerary.length, parsed.data.items.length + 1, '추가는 뒤에 붙는다');

  // 기존 일정을 지우고 새로 채우기
  const replaced = await call(`/api/trips/${trip.id}/itinerary/bulk`, {
    method: 'POST',
    body: { items: [{ day: 3, time: '', place: '새 일정', region: '', memo: '' }], replaceExisting: true },
  });
  assert.equal(replaced.status, 201);
  assert.equal(replaced.data.replaced, true);
  assert.equal(replaced.data.itinerary.length, 1, '기존 일정은 교체된다');
  assert.equal(replaced.data.itinerary[0].place, '새 일정');
  assert.equal(replaced.data.itinerary[0].time, '');

  // 잘못된 항목은 몇 번째인지 알려 준다
  const bad = await call(`/api/trips/${trip.id}/itinerary/bulk`, { method: 'POST', body: { items: [{ day: 1, place: 'x' }, { day: 1, place: '' }] } });
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /2번째 일정/);

  assert.equal((await call(`/api/trips/${trip.id}/itinerary/bulk`, { method: 'POST', body: { items: [] } })).status, 400);
  assert.equal((await call(`/api/trips/${trip.id}/itinerary/bulk`, { method: 'POST', body: {} })).status, 400);
  assert.equal((await call('/api/trips/trp_none/itinerary/bulk', { method: 'POST', body: { items: [{ day: 1, place: 'x' }] } })).status, 404);
});

test('폴링: 버전이 같으면 unchanged, 바뀌면 전체 데이터', async () => {
  const trip = await newTrip({ name: '폴링 테스트', startDate: '2027-11-01', endDate: '2027-11-02', template: 'twoFamilies' });
  const same = await call(`/api/trips/${trip.id}/poll?version=${trip.version}`);
  assert.equal(same.data.unchanged, true);
  assert.equal(same.data.version, trip.version);

  await call(`/api/trips/${trip.id}/itinerary`, { method: 'POST', body: { day: 1, place: '공항' } });
  const changed = await call(`/api/trips/${trip.id}/poll?version=${trip.version}`);
  assert.equal(changed.data.unchanged, undefined);
  assert.equal(changed.data.id, trip.id);
  assert.ok(changed.data.version > trip.version);
});

test('동시에 여러 지출을 넣어도 유실 없이 저장된다', async () => {
  const trip = await newTrip({ name: '동시성 테스트', startDate: '2027-12-01', endDate: '2027-12-02', template: 'twoFamilies' });
  const [a] = trip.participants;
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, i) => call(`/api/trips/${trip.id}/expenses`, {
      method: 'POST',
      body: { title: `동시 ${i}`, amount: 1000 + i, currency: 'base', payerId: a.id, date: '2027-12-01', split: { mode: 'even' } },
    }))
  );
  assert.ok(results.every((r) => r.status === 201));
  const full = (await call(`/api/trips/${trip.id}`)).data;
  assert.equal(full.expenses.length, 10);
  assert.equal(full.settlement.totalKrw, 10000 + (0 + 9) * 10 / 2);
});

test('여행 삭제', async () => {
  const trip = await newTrip({ name: '삭제 테스트', startDate: '2028-01-01', endDate: '2028-01-02', template: 'twoFamilies' });
  const del = await call(`/api/trips/${trip.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  assert.equal((await call(`/api/trips/${trip.id}`)).status, 404);
});

test('파일로 원자 저장되고 다시 불러올 수 있다', async () => {
  const file = path.join(dir, 'data', 'trips.json');
  assert.ok(fs.existsSync(file));
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(raw.trips.length >= 2);
  const fresh = new JsonStore(path.dirname(file));
  await fresh.load();
  assert.equal(fresh.snapshot().trips.length, raw.trips.length);
  assert.ok(fresh.snapshot().trips.every((t) => Array.isArray(t.participants) && t.participants.length >= 2));
});

test('없는 여행/지출은 404, 잘못된 JSON 은 400', async () => {
  assert.equal((await call('/api/trips/trp_none')).status, 404);
  const trip = await newTrip({ name: '404 테스트', startDate: '2028-02-01', endDate: '2028-02-02', template: 'twoFamilies' });
  assert.equal((await call(`/api/trips/${trip.id}/expenses/exp_none`, { method: 'PATCH', body: {} })).status, 404);
  const bad = await fetch(`${base}/api/trips`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{oops' });
  assert.equal(bad.status, 400);
});

test('송금 기록(정산 완료) API — 추가·삭제 · 남은 송금 · 저장', async () => {
  const trip = await newTrip({
    name: '송금 기록 테스트', startDate: '2028-03-01', endDate: '2028-03-03', localCurrency: 'EUR', exchangeRate: 1500, template: 'twoFamilies',
  });
  const [a, b] = trip.participants;
  assert.deepEqual(trip.settlements, [], '새 여행은 송금 기록 0건');
  const added = await call(`/api/trips/${trip.id}/expenses`, {
    method: 'POST',
    body: { title: '숙소', amount: 180, currency: 'local', payerId: a.id, date: '2028-03-01', split: { mode: 'even' } },
  });
  assert.equal(added.data.settlement.transfers.length, 1);
  assert.deepEqual(added.data.settlement.settlements, []);

  // 검증 오류
  assert.equal((await call(`/api/trips/${trip.id}/settlements`, { method: 'POST', body: { fromId: b.id, toId: b.id, amount: 1000 } })).status, 400, '같은 사람');
  assert.equal((await call(`/api/trips/${trip.id}/settlements`, { method: 'POST', body: { fromId: 'ptc_none', toId: a.id, amount: 1000 } })).status, 400, '없는 참여자');
  assert.equal((await call(`/api/trips/${trip.id}/settlements`, { method: 'POST', body: { fromId: b.id, toId: a.id, amount: 0 } })).status, 400, '0원');
  assert.equal((await call(`/api/trips/${trip.id}/settlements`, { method: 'POST', body: { fromId: b.id, toId: a.id, amount: 1000 } })).data.settlement.settlements.length, 1, '금액 검증 뒤 정상 기록');
  const first = (await call(`/api/trips/${trip.id}`)).data.settlement.settlements[0];
  await call(`/api/trips/${trip.id}/settlements/${first.id}`, { method: 'DELETE' });
  assert.equal((await call('/api/trips/trp_none/settlements', { method: 'POST', body: { fromId: b.id, toId: a.id, amount: 1000 } })).status, 404);

  // 일부만 정산 완료 → 남은 송금만 안내
  const posted = await call(`/api/trips/${trip.id}/settlements`, { method: 'POST', body: { fromId: b.id, toId: a.id, amount: 100000 } });
  assert.equal(posted.status, 201);
  assert.equal(posted.data.settlement.settlements.length, 1);
  const rec = posted.data.settlement.settlements[0];
  assert.match(rec.id, /^stl_/);
  assert.equal(rec.fromId, b.id);
  assert.equal(rec.toId, a.id);
  assert.equal(rec.amount, 100000);
  assert.equal(rec.from.name, b.name);
  assert.equal(rec.to.name, a.name);
  assert.match(rec.createdAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(posted.data.settlement.transfers.length, 1);
  assert.equal(posted.data.settlement.transfers[0].amount, 35000, '보낸 100,000원을 빼고 35,000원만 남는다');
  assert.equal(posted.data.settlement.participants.find((p) => p.id === b.id).settledOut, 100000);
  assert.equal(posted.data.settlement.participants.find((p) => p.id === a.id).settledIn, 100000);
  assert.equal(posted.data.settlements.length, 1, 'trip 원본에도 기록이 남는다');

  // 파일에도 저장된다
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'trips.json'), 'utf8'));
  const stored = raw.trips.find((t) => t.id === trip.id);
  assert.equal(stored.settlements.length, 1);

  // 지출을 더 넣어도 이미 보낸 금액은 그대로 반영
  const later = await call(`/api/trips/${trip.id}/expenses`, {
    method: 'POST',
    body: { title: '택시', amount: 45000, currency: 'base', payerId: b.id, date: '2028-03-02', split: { mode: 'even' } },
  });
  assert.equal(later.data.settlement.totalKrw, 315000);
  assert.equal(later.data.settlement.transfers.length, 1);
  assert.equal(later.data.settlement.transfers[0].amount, 12500);
  assert.equal(later.data.settlement.transfers[0].from.id, b.id);
  assert.equal(later.data.settlement.participants.find((p) => p.id === a.id).settledIn, 100000, '기록은 새 지출 뒤에도 유지');

  // 삭제 → 송금 안내로 복원 (남은 45,000원 지출까지 포함해 다시 계산)
  const removed = await call(`/api/trips/${trip.id}/settlements/${rec.id}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.data.settlement.settlements, []);
  assert.equal(removed.data.settlement.participants.find((p) => p.id === a.id).settledIn, 0);
  assert.equal(removed.data.settlement.transfers[0].amount, 112500);
  assert.equal(removed.data.settlement.transfers[0].from.id, b.id);
  assert.equal((await call(`/api/trips/${trip.id}/settlements/${rec.id}`, { method: 'DELETE' })).status, 404, '이미 지운 기록은 404');
  assert.equal((await call(`/api/trips/${trip.id}/settlements/stl_nope`, { method: 'DELETE' })).status, 404);
});

test('예전 저장 데이터(송금 기록 칸 없음)도 그대로 열리고 settlements=[] 로 맞춘다', async () => {
  const legacyDir = path.join(dir, 'legacy');
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, 'trips.json'), JSON.stringify({
    trips: [{
      id: 'trp_legacy', code: 'LEGC01', name: '예전 여행', subtitle: '', startDate: '2026-01-01', endDate: '2026-01-02',
      baseCurrency: 'KRW', localCurrency: 'EUR', exchangeRate: 1500,
      participants: [{ id: 'lt_a', name: 'A', type: 'person', adults: 1, kids: 0 }, { id: 'lt_b', name: 'B', type: 'person', adults: 1, kids: 0 }],
      expenses: [{ id: 'le_1', title: '식사', amount: 30000, currency: 'base', payerId: 'lt_a', date: '2026-01-01', split: { mode: 'even' } }],
      itinerary: [], version: 3, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }],
  }));
  const legacyStore = new JsonStore(legacyDir);
  await legacyStore.load();
  const t = legacyStore.snapshot().trips[0];
  assert.deepEqual(t.settlements, [], '없던 칸이 []로 채워진다');
  assert.equal(toClient(t).settlement.transfers[0].amount, 15000, '정산은 그대로 계산된다');
});

// ── 정산 금액을 환율 변경에서 보호 (lockedRate) ──────────────────────
test('정산 완료 뒤 환율을 바꿔도 정산 금액·딱 맞아요가 유지되고, 새 지출만 새 환율을 쓴다', async () => {
  const trip = await newTrip({
    name: '환율 고정 테스트', startDate: '2028-04-01', endDate: '2028-04-03', localCurrency: 'EUR', exchangeRate: 1500, template: 'twoFamilies',
  });
  const [a, b] = trip.participants;
  const created = await call(`/api/trips/${trip.id}/expenses`, {
    method: 'POST',
    body: { title: '숙소', amount: 180, currency: 'local', payerId: a.id, date: '2028-04-01', split: { mode: 'even' } },
  });
  const expId = created.data.expenses[0].id;
  assert.equal(created.data.settlement.totalKrw, 270000);
  assert.equal(created.data.expenses[0].lockedRate, undefined, '정산 전에는 환율을 고정하지 않는다');

  // 정산 완료 → 이 시점 환율(1,500원)이 지출에 고정된다
  const done = await call(`/api/trips/${trip.id}/settlements`, { method: 'POST', body: { fromId: b.id, toId: a.id, amount: 135000 } });
  assert.equal(done.status, 201);
  assert.deepEqual(done.data.settlement.transfers, []);
  assert.equal(done.data.expenses.find((e) => e.id === expId).lockedRate, 1500, '정산 완료 시점 환율이 고정');

  // 환율 변경 → 정산 완료된 지출은 그때 환율 그대로, 딱 맞아요 유지
  const patched = await call(`/api/trips/${trip.id}`, { method: 'PATCH', body: { exchangeRate: 1600 } });
  assert.equal(patched.status, 200);
  assert.equal(patched.data.exchangeRate, 1600);
  assert.equal(patched.data.settlement.totalKrw, 270000, '환율을 바꿔도 정산 완료된 지출 금액은 그대로');
  assert.deepEqual(patched.data.settlement.transfers, [], '딱 맞아요 유지');
  assert.equal(patched.data.expenses.find((e) => e.id === expId).lockedRate, 1500);

  // 새 외화 지출은 바뀐 환율(1,600원)로 계산 → 그 차액만 송금 안내에 뜬다
  const added = await call(`/api/trips/${trip.id}/expenses`, {
    method: 'POST',
    body: { title: '택시', amount: 10, currency: 'local', payerId: b.id, date: '2028-04-02', split: { mode: 'even' } },
  });
  const taxi = added.data.expenses.find((e) => e.title === '택시');
  assert.equal(taxi.krw, 16000, '새 지출은 1,600원 × 10 EUR');
  assert.equal(taxi.lockedRate, undefined, '새 지출은 아직 고정 전');
  assert.equal(added.data.settlement.totalKrw, 286000);
  assert.equal(added.data.settlement.transfers.length, 1);
  assert.equal(added.data.settlement.transfers[0].from.id, a.id);
  assert.equal(added.data.settlement.transfers[0].to.id, b.id);
  assert.equal(added.data.settlement.transfers[0].amount, 8000, '새 지출 부담분 8,000원만 남는다');
});

test('정산 완료를 취소하면 환율 고정이 풀려 최신 환율이 다시 반영된다', async () => {
  const trip = await newTrip({
    name: '환율 고정 해제 테스트', startDate: '2028-05-01', endDate: '2028-05-03', localCurrency: 'EUR', exchangeRate: 1500, template: 'twoFamilies',
  });
  const [a, b] = trip.participants;
  await call(`/api/trips/${trip.id}/expenses`, {
    method: 'POST',
    body: { title: '숙소', amount: 180, currency: 'local', payerId: a.id, date: '2028-05-01', split: { mode: 'even' } },
  });
  const done = await call(`/api/trips/${trip.id}/settlements`, { method: 'POST', body: { fromId: b.id, toId: a.id, amount: 135000 } });
  const rec = done.data.settlement.settlements[0];
  const at1600 = await call(`/api/trips/${trip.id}`, { method: 'PATCH', body: { exchangeRate: 1600 } });
  assert.equal(at1600.data.settlement.totalKrw, 270000);
  assert.deepEqual(at1600.data.settlement.transfers, []);

  // 취소 → 고정 해제 → 1,600원으로 다시 계산되고 송금 안내도 다시 생긴다
  const undone = await call(`/api/trips/${trip.id}/settlements/${rec.id}`, { method: 'DELETE' });
  assert.equal(undone.status, 200);
  assert.equal(undone.data.expenses[0].lockedRate, undefined, '고정이 풀린다');
  assert.equal(undone.data.settlement.totalKrw, 288000, '최신 환율 1,600원 반영');
  assert.equal(undone.data.settlement.transfers.length, 1);
  assert.equal(undone.data.settlement.transfers[0].amount, 144000);
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'trips.json'), 'utf8'));
  const stored = raw.trips.find((x) => x.id === trip.id);
  assert.equal(stored.expenses[0].lockedRate, undefined, '파일에도 고정이 남지 않는다');
});

test('예전처럼 정산만 하고 환율을 고정하지 못한 지출도 환율 변경 때 이전 환율로 보호된다', async () => {
  const trip = await newTrip({
    name: '예전 데이터 보호 테스트', startDate: '2028-06-01', endDate: '2028-06-03', localCurrency: 'EUR', exchangeRate: 1500, template: 'twoFamilies',
  });
  const [a, b] = trip.participants;
  await call(`/api/trips/${trip.id}/expenses`, {
    method: 'POST',
    body: { title: '숙소', amount: 180, currency: 'local', payerId: a.id, date: '2028-06-01', split: { mode: 'even' } },
  });
  await call(`/api/trips/${trip.id}/settlements`, { method: 'POST', body: { fromId: b.id, toId: a.id, amount: 135000 } });

  // 이번 패치 전에 저장된 데이터처럼 고정값을 지운다
  await store.write((state) => {
    const x = state.trips.find((s) => s.id === trip.id);
    for (const e of x.expenses) delete e.lockedRate;
  });
  const before = (await call(`/api/trips/${trip.id}`)).data;
  assert.equal(before.settlement.totalKrw, 270000);
  assert.equal(before.expenses[0].lockedRate, undefined);

  // 환율을 바꾸면 바뀌기 직전 환율(1,500원)로 고정해 화면 금액을 지킨다
  const patched = await call(`/api/trips/${trip.id}`, { method: 'PATCH', body: { exchangeRate: 1620 } });
  assert.equal(patched.data.exchangeRate, 1620);
  assert.equal(patched.data.expenses[0].lockedRate, 1500, '바뀌기 직전 환율로 고정');
  assert.equal(patched.data.settlement.totalKrw, 270000);
  assert.deepEqual(patched.data.settlement.transfers, []);

  // 정산 완료가 없는 여행은 지금처럼 새 환율로 계산된다
  const fresh = await newTrip({
    name: '미정산 환율 테스트', startDate: '2028-06-05', endDate: '2028-06-06', localCurrency: 'EUR', exchangeRate: 1500, template: 'twoFamilies',
  });
  await call(`/api/trips/${fresh.id}/expenses`, {
    method: 'POST',
    body: { title: '입장권', amount: 100, currency: 'local', payerId: fresh.participants[0].id, date: '2028-06-05', split: { mode: 'even' } },
  });
  const repriced = await call(`/api/trips/${fresh.id}`, { method: 'PATCH', body: { exchangeRate: 1620 } });
  assert.equal(repriced.data.expenses[0].lockedRate, undefined, '미정산 지출은 고정하지 않는다');
  assert.equal(repriced.data.settlement.totalKrw, 162000, '미정산 지출은 새 환율로');
});

// ── 일정 순서 바꾸기(order) · 사이에 추가(insertAt) ──────────────────
async function itineraryTrip(name, dates = ['2029-01-01', '2029-01-05']) {
  const trip = await newTrip({ name, startDate: dates[0], endDate: dates[1], template: 'twoFamilies' });
  const add = async (day, time, place) => {
    const res = await call(`/api/trips/${trip.id}/itinerary`, { method: 'POST', body: { day, time, place } });
    assert.equal(res.status, 201);
    return res.data;
  };
  await add(1, '09:00', 'A');
  await add(1, '10:00', 'B');
  await add(1, '11:00', 'C');
  await add(2, '09:00', 'D');
  const full = (await call(`/api/trips/${trip.id}`)).data;
  return { trip, full };
}

test('일정 순서(order): 하루 안에서 바꾸고 다른 날로 옮겨도 다시 열어도 그대로', async () => {
  const { trip } = await itineraryTrip('순서 테스트');
  let full = (await call(`/api/trips/${trip.id}`)).data;
  assert.deepEqual(full.itinerary.map((i) => i.place), ['A', 'B', 'C', 'D'], '처음에는 시간 순서');
  assert.ok(full.itinerary.every((i) => i.order === undefined), '손대기 전에는 order 없이 시간 순서 (예전과 똑같이)');

  // 같은 날 — C 를 맨 앞으로
  let day1 = full.itinerary.filter((i) => i.day === 1);
  let res = await call(`/api/trips/${trip.id}/itinerary/reorder`, {
    method: 'PUT',
    body: { items: ['C', 'A', 'B'].map((place, order) => ({ id: day1.find((i) => i.place === place).id, day: 1, order })) },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.itinerary.map((i) => i.place), ['C', 'A', 'B', 'D']);
  assert.deepEqual(res.data.itinerary.filter((i) => i.day === 1).map((i) => i.order), [0, 1, 2]);

  // 다른 날로 — B 를 Day 2 맨 앞으로 (두 날의 순서를 함께 보낸다)
  const b = res.data.itinerary.find((i) => i.place === 'B');
  const d = res.data.itinerary.find((i) => i.place === 'D');
  const a = res.data.itinerary.find((i) => i.place === 'A');
  const c = res.data.itinerary.find((i) => i.place === 'C');
  res = await call(`/api/trips/${trip.id}/itinerary/reorder`, {
    method: 'PUT',
    body: { items: [
      { id: c.id, day: 1, order: 0 },
      { id: a.id, day: 1, order: 1 },
      { id: b.id, day: 2, order: 0 },
      { id: d.id, day: 2, order: 1 },
    ] },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.itinerary.map((i) => `${i.day}:${i.place}`), ['1:C', '1:A', '2:B', '2:D']);
  assert.equal(res.data.itinerary.find((i) => i.id === b.id).day, 2);
  assert.equal(res.data.itinerary.find((i) => i.id === b.id).time, '10:00', '시간은 그대로 둔다');
  const before = { version: trip.version };

  // 파일에 저장되고, 다시 열어도 같은 순서
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'trips.json'), 'utf8'));
  const stored = raw.trips.find((t) => t.id === trip.id);
  assert.deepEqual(stored.itinerary.slice().sort((x, y) => y.day - x.day || x.order - y.order).map((i) => `${i.day}:${i.place}`), ['2:B', '2:D', '1:C', '1:A']);
  const reloaded = (await call(`/api/trips/${trip.id}`)).data;
  assert.deepEqual(reloaded.itinerary.map((i) => `${i.day}:${i.place}`), ['1:C', '1:A', '2:B', '2:D']);
  assert.ok(reloaded.version > before.version, '순서를 바꾸면 version 이 올라 다른 기기도 받아 본다');

  // 같은 자리로 다시 보내면 그대로 (멱등)
  res = await call(`/api/trips/${trip.id}/itinerary/reorder`, {
    method: 'PUT',
    body: { items: reloaded.itinerary.map((it, order) => ({ id: it.id, day: it.day, order })) },
  });
  assert.deepEqual(res.data.itinerary.map((i) => `${i.day}:${i.place}`), ['1:C', '1:A', '2:B', '2:D']);

  // 한 항목만 보내도 같은 order 가 겹치면 요청 순서를 지킨다
  res = await call(`/api/trips/${trip.id}/itinerary/reorder`, {
    method: 'PUT',
    body: { items: [{ id: d.id, day: 2, order: 0 }] },
  });
  assert.deepEqual(res.data.itinerary.filter((i) => i.day === 2).map((i) => i.place), ['D', 'B'], 'D 를 0번으로 보내 맨 앞');
});

test('일정 순서: 잘못된 요청은 400/404, 잠긴 여행은 비밀번호 없이 401', async () => {
  const { trip, full } = await itineraryTrip('순서 검증');
  const id = full.itinerary[0].id;
  assert.equal((await call(`/api/trips/${trip.id}/itinerary/reorder`, { method: 'PUT', body: {} })).status, 400);
  assert.equal((await call(`/api/trips/${trip.id}/itinerary/reorder`, { method: 'PUT', body: { items: [] } })).status, 400);
  assert.equal((await call(`/api/trips/${trip.id}/itinerary/reorder`, { method: 'PUT', body: { items: [{ id: 'itn_nope', day: 1, order: 0 }] } })).status, 404);
  assert.equal((await call(`/api/trips/${trip.id}/itinerary/reorder`, { method: 'PUT', body: { items: [{ id, day: 0, order: 0 }] } })).status, 400);
  assert.equal((await call(`/api/trips/${trip.id}/itinerary/reorder`, { method: 'PUT', body: { items: [{ id, day: 1, order: 'x' }] } })).status, 400);

  const locked = await newTrip({ name: '잠긴 순서', startDate: '2029-02-01', endDate: '2029-02-02', template: 'twoFamilies', pin: '4821' });
  const added = await call(`/api/trips/${locked.id}/itinerary`, { method: 'POST', body: { day: 1, place: '공항' }, headers: { 'X-Trip-Pin-Token': locked.token } });
  assert.equal(added.status, 201);
  const item = added.data.itinerary[0];
  const denied = await call(`/api/trips/${locked.id}/itinerary/reorder`, { method: 'PUT', body: { items: [{ id: item.id, day: 1, order: 0 }] } });
  assert.equal(denied.status, 401, '비밀번호 없이는 순서를 바꿀 수 없다');
  assert.equal(denied.data.code, 'PIN_REQUIRED');
  const permitted = await call(`/api/trips/${locked.id}/itinerary/reorder`, {
    method: 'PUT',
    body: { items: [{ id: item.id, day: 1, order: 0 }] },
    headers: { 'X-Trip-Pin-Token': locked.token },
  });
  assert.equal(permitted.status, 200);
});

test('일정 사이에 추가(insertAt): 그 자리에 들어가고 입력한 시간은 그대로', async () => {
  const { trip, full } = await itineraryTrip('사이 추가');
  const day1 = full.itinerary.filter((i) => i.day === 1);

  // B(10:00) 와 C(11:00) 사이에 08:00 일정을 넣어도 자리는 그 사이
  const between = await call(`/api/trips/${trip.id}/itinerary`, {
    method: 'POST',
    body: { day: 1, time: '08:00', place: '사이', insertAt: 2 },
  });
  assert.equal(between.status, 201);
  assert.deepEqual(between.data.itinerary.filter((i) => i.day === 1).map((i) => i.place), ['A', 'B', '사이', 'C']);
  assert.deepEqual(between.data.itinerary.filter((i) => i.day === 1).map((i) => i.order), [0, 1, 2, 3]);
  const made = between.data.itinerary.find((i) => i.id === between.data.createdId);
  assert.equal(made.time, '08:00', '입력한 시간을 덮어쓰지 않는다');

  // 맨 앞(0)에도 들어간다
  const first = await call(`/api/trips/${trip.id}/itinerary`, { method: 'POST', body: { day: 1, place: '맨앞', insertAt: 0 } });
  assert.deepEqual(first.data.itinerary.filter((i) => i.day === 1).map((i) => i.place), ['맨앞', 'A', 'B', '사이', 'C']);

  // 범위를 넘는 값은 끝으로
  const last = await call(`/api/trips/${trip.id}/itinerary`, { method: 'POST', body: { day: 1, place: '끝', insertAt: 99 } });
  assert.deepEqual(last.data.itinerary.filter((i) => i.day === 1).map((i) => i.place), ['맨앞', 'A', 'B', '사이', 'C', '끝']);

  // insertAt 없이 추가하면 — 순서를 아직 손대지 않은 날은 지금처럼 시간 순서
  await call(`/api/trips/${trip.id}/itinerary`, { method: 'POST', body: { day: 3, time: '09:00', place: '3-아침' } });
  await call(`/api/trips/${trip.id}/itinerary`, { method: 'POST', body: { day: 3, time: '12:00', place: '3-점심' } });
  const plain = await call(`/api/trips/${trip.id}/itinerary`, { method: 'POST', body: { day: 3, time: '10:30', place: '3-시간순' } });
  assert.deepEqual(plain.data.itinerary.filter((i) => i.day === 3).map((i) => i.place), ['3-아침', '3-시간순', '3-점심'], '새 일정은 시간 자리에 들어간다');

  // 이미 손가락으로 순서를 정해 둔 날(insertAt)은 새 일정을 시간순으로 끼워 넣지 않고 맨 뒤에 붙인다 — 정해 둔 순서를 지킨다
  const appended = await call(`/api/trips/${trip.id}/itinerary`, { method: 'POST', body: { day: 1, time: '10:30', place: '뒤에' } });
  assert.equal(appended.data.itinerary.filter((i) => i.day === 1).map((i) => i.place).pop(), '뒤에');

  // 다른 날로 수정하면 그 날 맨 뒤로
  const moved = await call(`/api/trips/${trip.id}/itinerary/${day1[0].id}`, { method: 'PATCH', body: { day: 2 } });
  assert.equal(moved.data.itinerary.filter((i) => i.day === 2).map((i) => i.place).pop(), 'A');
  assert.deepEqual(moved.data.itinerary.filter((i) => i.day === 1).map((i) => i.order), [0, 1, 2, 3, 4, 5], '남은 날의 순서는 촘촘하게');

  // 지운 뒤에도 그 날 순서는 촘촘하게
  const gone = await call(`/api/trips/${trip.id}/itinerary/${moved.data.itinerary.find((i) => i.place === '사이').id}`, { method: 'DELETE' });
  assert.deepEqual(gone.data.itinerary.filter((i) => i.day === 1).map((x) => x.order), [0, 1, 2, 3, 4]);
});

test('order 칸이 없던 예전 일정은 지금 보이던 시간 순서 그대로', async () => {
  const legacyDir = path.join(dir, 'legacy-order');
  fs.mkdirSync(legacyDir, { recursive: true });
  const item = (id, time, place) => ({ id, day: 1, time, place, region: '', memo: '', mapUrl: '', createdAt: '2026-01-01T00:00:00.000Z' });
  fs.writeFileSync(path.join(legacyDir, 'trips.json'), JSON.stringify({
    trips: [{
      id: 'trp_orderless', code: 'ORDR01', name: '예전 일정', subtitle: '', startDate: '2026-01-01', endDate: '2026-01-02',
      baseCurrency: 'KRW', localCurrency: 'EUR', exchangeRate: 1500,
      participants: [{ id: 'lo_a', name: 'A', type: 'person', adults: 1, kids: 0 }, { id: 'lo_b', name: 'B', type: 'person', adults: 1, kids: 0 }],
      expenses: [], settlements: [],
      itinerary: [item('li_3', '18:00', '저녁'), item('li_1', '09:00', '아침'), item('li_2', '', '시간 미정'), item('li_4', '12:00', '점심')],
      version: 1, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }],
  }));
  const legacyStore = new JsonStore(legacyDir);
  await legacyStore.load();
  const t = legacyStore.snapshot().trips[0];
  assert.ok(t.itinerary.every((x) => !('order' in x)), 'order 칸은 생기지 않는다');
  assert.deepEqual(toClient(t).itinerary.map((x) => x.place), ['아침', '점심', '저녁', '시간 미정'], '시간 순서 그대로 (시간 미정은 맨 뒤)');
});
