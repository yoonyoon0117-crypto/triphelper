'use strict';
/**
 * 일정 사진 API 테스트 — 업로드·조회·삭제, PIN 잠금, 용량·형식 제한, 그리고 지울 때 파일 정리.
 *   node --test test/photos.test.js
 *
 * 주의: 테스트용 사진은 개인 사진이 아닌 단색 JPEG 한 장을 base64 로 넣어 씁니다.
 *       테스트용 PIN 도 실제 사용하는 비밀번호와 무관한 임의 숫자입니다.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { JsonStore } = require('../lib/store');
const { createApp } = require('../server');
const { seedTrip } = require('../lib/trips');
const { TripPinAuth } = require('../lib/pin');
const { createPhotoStore, sniffMime, MAX_PHOTO_BYTES, MAX_PHOTOS_PER_ITEM } = require('../lib/photos');

// 64×48 단색(하늘색) JPEG — 사람·장소와 무관한 테스트용 이미지
const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAAwAEADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD3+iiivRPMCiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooA//9k=',
  'base64'
);
const PNG_HEADER = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, 0)]);
const TEST_PIN = '5824'; // 테스트 전용 임의 숫자

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'trip-photos-test-'));
const dataDir = path.join(tmpRoot, 'data');
const store = new JsonStore(dataDir);
let server;
let base;
let trip;

test.before(async () => {
  await store.load();
  await store.write((state) => { state.trips.push(seedTrip()); });
  const app = createApp(store, { rateLookup: async () => ({ rate: 1500, quotedRate: 1500, baseUnit: 1, quotedAt: null }) });
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  trip = (await (await fetch(`${base}/api/trips`)).json()).trips[0];
});

test.after(() => { if (server) server.close(); });

async function call(pathname, { method = 'GET', body, headers } = {}) {
  const h = { ...(headers || {}) };
  if (body !== undefined && !h['Content-Type']) h['Content-Type'] = 'application/json';
  const res = await fetch(base + pathname, {
    method,
    headers: Object.keys(h).length ? h : undefined,
    body: body === undefined ? undefined : (Buffer.isBuffer(body) ? body : JSON.stringify(body)),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, res };
}

async function newItem(place = '사진 테스트 일정') {
  const r = await call(`/api/trips/${trip.id}/itinerary`, { method: 'POST', body: { day: 1, time: '09:00', place } });
  assert.equal(r.status, 201);
  assert.ok(r.data.createdId, 'createdId 로 새 일정 id 를 알려 준다');
  return r.data.createdId;
}

async function upload(itemId, buf = JPEG, type = 'image/jpeg', qs = '?w=64&h=48') {
  return call(`/api/trips/${trip.id}/itinerary/${itemId}/photos${qs}`, {
    method: 'POST',
    body: buf,
    headers: { 'Content-Type': type },
  });
}

const photoFile = (photo) => path.join(dataDir, 'photos', trip.id, `${photo.id}.${photo.mime === 'image/png' ? 'png' : 'jpg'}`);

test('사진 올리기 → 메타데이터·파일·조회(바이트 그대로)', async () => {
  const itemId = await newItem('바우처 사진 일정');
  const before = (await call(`/api/trips/${trip.id}`)).data.version;
  const up = await upload(itemId);
  assert.equal(up.status, 201);
  assert.ok(up.data.photo && up.data.photo.id.startsWith('pho_'));
  assert.equal(up.data.photo.mime, 'image/jpeg');
  assert.equal(up.data.photo.bytes, JPEG.length);
  assert.equal(up.data.photo.w, 64);
  assert.equal(up.data.photo.h, 48);
  const saved = up.data.itinerary.find((i) => i.id === itemId);
  assert.equal(saved.photos.length, 1);
  assert.ok(up.data.version > before, '사진을 올리면 여행 버전이 올라간다');

  const file = photoFile(up.data.photo);
  assert.ok(fs.existsSync(file), 'DATA_DIR/photos/<여행>/<사진>.jpg 에 파일로 저장');
  assert.equal(fs.statSync(file).size, JPEG.length);

  const got = await fetch(`${base}/api/trips/${trip.id}/itinerary/${itemId}/photos/${up.data.photo.id}`);
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('content-type'), 'image/jpeg');
  assert.match(got.headers.get('cache-control'), /private/);
  const bytes = Buffer.from(await got.arrayBuffer());
  assert.deepEqual(bytes, JPEG, '올린 바이트와 똑같이 돌려준다');

  // 없는 사진·일정은 404
  assert.equal((await call(`/api/trips/${trip.id}/itinerary/${itemId}/photos/pho_none`)).status, 404);
  assert.equal((await call(`/api/trips/${trip.id}/itinerary/itn_none/photos/${up.data.photo.id}`)).status, 404);
});

test('사진 지우기 → 파일도 삭제', async () => {
  const itemId = await newItem('지우기 테스트');
  const up = await upload(itemId);
  const file = photoFile(up.data.photo);
  assert.ok(fs.existsSync(file));

  const del = await call(`/api/trips/${trip.id}/itinerary/${itemId}/photos/${up.data.photo.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  assert.equal(del.data.itinerary.find((i) => i.id === itemId).photos.length, 0);
  assert.ok(!fs.existsSync(file), '지운 사진 파일은 디스크에서도 사라진다');
  assert.equal((await call(`/api/trips/${trip.id}/itinerary/${itemId}/photos/${up.data.photo.id}`)).status, 404);
});

test(`일정 하나에 사진 ${MAX_PHOTOS_PER_ITEM}장까지 — 넘으면 400`, async () => {
  const itemId = await newItem('장수 제한');
  for (let i = 0; i < MAX_PHOTOS_PER_ITEM; i++) {
    assert.equal((await upload(itemId)).status, 201, `${i + 1}번째 사진`);
  }
  const over = await upload(itemId);
  assert.equal(over.status, 400);
  assert.equal(over.data.code, 'PHOTO_LIMIT');
  assert.match(over.data.error, /5장까지/);
});

test('형식·용량 제한 — JPG·PNG·WEBP 만, 빈 파일·큰 파일·엉뚱한 바이트 거부', async () => {
  const itemId = await newItem('형식 제한');

  const text = await upload(itemId, Buffer.from('hello'), 'text/plain');
  assert.equal(text.status, 415);
  assert.equal(text.data.code, 'PHOTO_TYPE');

  const json = await upload(itemId, { fake: true }, 'application/json');
  assert.equal(json.status, 415, 'JSON 으로 올린 첨부는 사진이 아니다');

  const empty = await upload(itemId, Buffer.alloc(0), 'image/jpeg');
  assert.equal(empty.status, 400);
  assert.equal(empty.data.code, 'PHOTO_EMPTY');

  const junk = await upload(itemId, Buffer.from('not an image at all, just text'), 'image/jpeg');
  assert.equal(junk.status, 415);
  assert.equal(junk.data.code, 'PHOTO_TYPE', 'Content-Type 이 아니라 실제 바이트(매직 넘버)로 확인');

  const big = Buffer.concat([JPEG, Buffer.alloc(MAX_PHOTO_BYTES + 1024, 0)]);
  const tooBig = await upload(itemId, big);
  assert.equal(tooBig.status, 413);
  assert.match(tooBig.data.error, /4MB/);

  assert.equal(sniffMime(PNG_HEADER), 'image/png');
  assert.equal(sniffMime(JPEG), 'image/jpeg');
  assert.equal(sniffMime(Buffer.from('RIFF0000WEBPVP8 ')), 'image/webp');

  // PNG 는 png 확장자로 저장된다
  const png = await upload(itemId, PNG_HEADER, 'image/png');
  assert.equal(png.status, 201);
  assert.equal(png.data.photo.mime, 'image/png');
  assert.ok(fs.existsSync(path.join(dataDir, 'photos', trip.id, `${png.data.photo.id}.png`)));
});

test('일정을 지우면 그 사진 파일도 함께 정리된다', async () => {
  const itemId = await newItem('지울 일정');
  const a = await upload(itemId);
  const b = await upload(itemId);
  const files = [photoFile(a.data.photo), photoFile(b.data.photo)];
  assert.ok(files.every((f) => fs.existsSync(f)));

  const del = await call(`/api/trips/${trip.id}/itinerary/${itemId}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  assert.ok(files.every((f) => !fs.existsSync(f)), '일정과 함께 사진 파일도 사라진다');
});

test('일정 “지우고 새로 채우기”로 사라진 사진도 정리된다', async () => {
  const keepId = await newItem('남는 일정');
  const keep = await upload(keepId);
  const goneId = await newItem('사라질 일정');
  const gone = await upload(goneId);
  const goneFile = photoFile(gone.data.photo);
  assert.ok(fs.existsSync(goneFile));

  const bulk = await call(`/api/trips/${trip.id}/itinerary/bulk`, {
    method: 'POST',
    body: { items: [{ day: 2, place: '새 일정', photos: [{ id: 'pho_fake' }] }], replaceExisting: true },
  });
  assert.equal(bulk.status, 201);
  assert.equal(bulk.data.replaced, true);
  assert.ok(!fs.existsSync(goneFile), '교체로 사라진 일정의 사진 파일 삭제');
  assert.ok(fs.existsSync(photoFile(keep.data.photo)) === false, '남겨 두지 않은 일정의 사진도 함께 정리');
  // 클라이언트가 보낸 photos 메타데이터는 무시된다(사진은 업로드 API 로만)
  assert.deepEqual(bulk.data.itinerary[0].photos, []);
});

test('여행을 지우면 사진 폴더째 정리된다', async () => {
  const created = await call('/api/trips', {
    method: 'POST',
    body: { name: '사진 정리 여행', startDate: '2028-05-01', endDate: '2028-05-02', template: 'twoFamilies' },
  });
  assert.equal(created.status, 201);
  const tid = created.data.id;
  const item = await call(`/api/trips/${tid}/itinerary`, { method: 'POST', body: { day: 1, place: '공항' } });
  const up = await call(`/api/trips/${tid}/itinerary/${item.data.createdId}/photos`, {
    method: 'POST',
    body: JPEG,
    headers: { 'Content-Type': 'image/jpeg' },
  });
  assert.equal(up.status, 201);
  const dir = path.join(dataDir, 'photos', tid);
  assert.ok(fs.existsSync(dir));

  assert.equal((await call(`/api/trips/${tid}`, { method: 'DELETE' })).status, 200);
  assert.ok(!fs.existsSync(dir), '여행 사진 폴더가 통째로 삭제된다');
});

test('PIN 잠금 — 그 여행의 토큰 없이는 사진 업로드·조회·삭제 모두 401', async () => {
  const lockedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'trip-photos-pin-'));
  const lockedData = path.join(lockedRoot, 'data');
  const lockedStore = new JsonStore(lockedData);
  await lockedStore.load();
  await lockedStore.write((state) => {
    const a = seedTrip();
    a.name = '사진 잠금 A';
    const b = seedTrip();
    b.name = '사진 잠금 B';
    state.trips.push(a, b);
  });
  const auth = new TripPinAuth({ dataDir: lockedData });
  const app = createApp(lockedStore, {
    pin: auth,
    rateLookup: async () => ({ rate: 1500, quotedRate: 1500, baseUnit: 1, quotedAt: null }),
  });
  let lockedServer;
  await new Promise((resolve) => { lockedServer = app.listen(0, '127.0.0.1', resolve); });
  const b = `http://127.0.0.1:${lockedServer.address().port}`;
  try {
    const a0 = lockedStore.snapshot().trips.find((t) => t.name === '사진 잠금 A');
    const b0 = lockedStore.snapshot().trips.find((t) => t.name === '사진 잠금 B');
    const aLock = await fetch(`${b}/api/trips/${a0.id}/pin/setup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: TEST_PIN }),
    });
    assert.equal(aLock.status, 200);
    const token = (await aLock.json()).token;
    assert.ok(token);
    const bLock = await fetch(`${b}/api/trips/${b0.id}/pin/setup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: '7043' }),
    });
    assert.equal(bLock.status, 200);

    const anon = await fetch(`${b}/api/trips`);
    assert.equal(anon.status, 200);
    assert.deepEqual((await anon.json()).trips, [], '잠긴 여행은 목록에도 안 보인다');

    const authHeaders = { 'X-Trip-Pin-Token': token, 'Content-Type': 'application/json' };
    const made = await (await fetch(`${b}/api/trips/${a0.id}/itinerary`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ day: 1, place: '잠금 테스트' }),
    })).json();
    const iid = made.createdId;

    // 토큰 없이 — 업로드·조회·삭제 모두 401
    const noUp = await fetch(`${b}/api/trips/${a0.id}/itinerary/${iid}/photos`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/jpeg' },
      body: JPEG,
    });
    assert.equal(noUp.status, 401);

    const okUp = await fetch(`${b}/api/trips/${a0.id}/itinerary/${iid}/photos`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/jpeg', 'X-Trip-Pin-Token': token },
      body: JPEG,
    });
    assert.equal(okUp.status, 201);
    const photo = (await okUp.json()).photo;

    const photoUrl = `${b}/api/trips/${a0.id}/itinerary/${iid}/photos/${photo.id}`;
    assert.equal((await fetch(photoUrl)).status, 401, '토큰 없는 사진 조회 401');
    const withToken = await fetch(photoUrl, { headers: { 'X-Trip-Pin-Token': token } });
    assert.equal(withToken.status, 200);
    assert.deepEqual(Buffer.from(await withToken.arrayBuffer()), JPEG);

    // A 의 토큰으로는 B 의 사진에 접근할 수 없다 (여행별로 따로 잠김)
    const bItn = await (await fetch(`${b}/api/trips/${b0.id}/itinerary`, {
      method: 'POST',
      headers: { 'X-Trip-Pin-Token': (await (await fetch(`${b}/api/trips/${b0.id}/pin/verify`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: '7043' }),
      })).json()).token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ day: 1, place: 'B 일정' }),
    })).json();
    const crossUp = await fetch(`${b}/api/trips/${b0.id}/itinerary/${bItn.createdId}/photos`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/jpeg', 'X-Trip-Pin-Token': token },
      body: JPEG,
    });
    assert.equal(crossUp.status, 401, 'A 토큰으로 B 사진 업로드 401');
    assert.equal((await fetch(`${b}/api/trips/${b0.id}`, { headers: { 'X-Trip-Pin-Token': token } })).status, 401);

    assert.equal((await fetch(photoUrl, { method: 'DELETE', headers: authHeaders })).status, 200);
    assert.equal((await fetch(photoUrl, { headers: { 'X-Trip-Pin-Token': token } })).status, 404);
  } finally {
    lockedServer.close();
  }
});

test('서버 시작 정리(sweep) — 여행이 사라진 폴더·참조 없는 파일을 지운다', async () => {
  const sweepRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'trip-photos-sweep-'));
  const photos = createPhotoStore(sweepRoot);
  const tripA = { id: 'trp_a', itinerary: [{ id: 'itn_a', photos: [{ id: 'pho_keep', mime: 'image/jpeg' }] }] };
  await fs.promises.mkdir(photos.dirFor('trp_a'), { recursive: true });
  await fs.promises.mkdir(photos.dirFor('trp_gone'), { recursive: true });
  await fs.promises.writeFile(path.join(photos.dirFor('trp_a'), 'pho_keep.jpg'), JPEG);
  await fs.promises.writeFile(path.join(photos.dirFor('trp_a'), 'pho_stray.jpg'), JPEG);
  await fs.promises.writeFile(path.join(photos.dirFor('trp_gone'), 'pho_x.jpg'), JPEG);

  const removed = await photos.sweep([tripA]);
  assert.ok(removed >= 2, `정리한 항목 ${removed}개`);
  assert.ok(fs.existsSync(path.join(photos.dirFor('trp_a'), 'pho_keep.jpg')), '쓰는 사진은 남긴다');
  assert.ok(!fs.existsSync(path.join(photos.dirFor('trp_a'), 'pho_stray.jpg')), '참조 없는 파일 삭제');
  assert.ok(!fs.existsSync(photos.dirFor('trp_gone')), '없는 여행 폴더 삭제');
});

test('사진 칸이 없던 예전 여행 데이터도 그대로 열린다', async () => {
  const oldRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'trip-photos-old-'));
  const dir = path.join(oldRoot, 'data');
  await fs.promises.mkdir(dir, { recursive: true });
  const old = seedTrip();
  for (const item of old.itinerary) delete item.photos;
  await fs.promises.writeFile(path.join(dir, 'trips.json'), JSON.stringify({ trips: [old] }, null, 2));
  const s = new JsonStore(dir);
  await s.load();
  assert.ok(s.snapshot().trips[0].itinerary.every((i) => Array.isArray(i.photos)), '불러올 때 photos=[] 로 맞춘다');
  const app = createApp(s, { rateLookup: async () => ({ rate: 1500, quotedRate: 1500, baseUnit: 1, quotedAt: null }) });
  const srv = await new Promise((resolve) => { const x = app.listen(0, '127.0.0.1', () => resolve(x)); });
  try {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/trips/${old.id}`);
    assert.equal(r.status, 200);
    assert.deepEqual((await r.json()).itinerary[0].photos, []);
  } finally {
    srv.close();
  }
});
