'use strict';
/**
 * 두 가족(그리고 친구들) 여행 정산·일정 PWA 서버.
 *   DATA_DIR 환경변수로 저장 위치를 바꿀 수 있습니다(기본 ./data, Railway 볼륨 /data).
 */
const path = require('node:path');
const express = require('express');
const { JsonStore } = require('./lib/store');
const {
  HttpError,
  CURRENCIES,
  MODE_LABELS,
  MAX_PARTICIPANTS,
  newId,
  createTrip,
  tripPatch,
  expenseInput,
  settlementInput,
  itineraryInput,
  participantInput,
  defaultParticipants,
  lockMissingExpenseRates,
  releaseExpenseRates,
  sortDayItems,
  normalizeDayOrders,
  nextOrderInDay,
  dayIsOrdered,
  toClient,
  summary,
  seedTrip,
  stamp,
} = require('./lib/trips');
const { createNaverRateClient, RateLookupError } = require('./lib/rates');
const { TripPinAuth, PinError, PIN_RE, verifyPin, makePinRecord, pinVersionOf, migrateLegacyPin } = require('./lib/pin');
const { parseItinerary } = require('./lib/itinerary-parser');
const {
  MAX_PHOTOS_PER_ITEM,
  MAX_PHOTO_BYTES,
  MIME_EXT,
  CONTENTS,
  PhotoError,
  createPhotoStore,
  itemPhotos,
} = require('./lib/photos');

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');

function createApp(store, options = {}) {
  const app = express();
  // 환율 조회 — 테스트에서는 options.rateLookup 으로 네이버 요청을 대체합니다.
  const rateLookup = options.rateLookup || createNaverRateClient();
  // 여행별 4자리 입장 비밀번호 — options.pin 으로 테스트용 인증기를 넣을 수 있습니다.
  const auth = options.pin || new TripPinAuth({ dataDir: options.dataDir || (store && store.dir) || DATA_DIR });
  // 일정 사진은 DATA_DIR/photos 아래 파일로 저장한다 (Railway 볼륨 /data → 배포해도 유지)
  const photos = createPhotoStore(store.dir);
  app.disable('x-powered-by');
  // Railway 같은 프록시 뒤에서도 https(보안 쿠키)·실제 접속 IP 를 알 수 있게
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '200kb' }));

  const pinCookie = (token, req) => {
    const parts = [`trip_pin=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${Math.floor(auth.tokenTtlMs / 1000)}`];
    if (req && req.secure) parts.push('Secure'); // https(Railway)에서만 Secure — 로컬 http 테스트에서도 저장되게
    return parts.join('; ');
  };
  const clientKey = (req, tripId) => {
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    return `${fwd || req.ip || 'unknown'}:${tripId || '-'}`;
  };

  const findTrip = (idOrCode) => {
    const s = store.snapshot();
    return s.trips.find((t) => t.id === idOrCode) || s.trips.find((t) => t.code === String(idOrCode).toUpperCase());
  };

  const requireTrip = (req, res) => {
    const trip = findTrip(req.params.id);
    if (!trip) throw new HttpError(404, '여행을 찾을 수 없습니다.');
    return trip;
  };

  const ok = (res, body, status = 200) => res.status(status).json(body);

  // ── 기본 정보·여행 목록·환율은 잠금 없이 열려 있다 (여행 목록은 보이고, 여는 순간 그 여행 PIN 을 묻는다) ──

  // ── 기본 정보 ─────────────────────────────────────────────
  app.get('/api/health', (req, res) => ok(res, { ok: true, trips: store.snapshot().trips.length }));

  app.get('/api/meta', (req, res) =>
    ok(res, {
      currencies: CURRENCIES,
      splitModes: Object.entries(MODE_LABELS).map(([id, label]) => ({ id, label })),
      maxParticipants: MAX_PARTICIPANTS,
    })
  );

  // ── 여행별 입장 비밀번호 API ─────────────────────────────────
  //   GET  /api/trips/:id/pin/status → { locked, unlocked }
  //   POST /api/trips/:id/pin/verify → 4자리 확인 후 그 여행을 연 토큰(+HttpOnly 쿠키)
  //   POST /api/trips/:id/pin/setup  → 비밀번호가 없던 여행에 처음 정하기
  //   POST /api/trips/:id/pin/change → 현재 비밀번호 확인 후 바꾸기(pinVersion+1 → 그 여행 토큰만 무효)
  app.get('/api/trips/:id/pin/status', (req, res, next) => {
    try {
      const trip = requireTrip(req, res);
      ok(res, { ...auth.status(req, trip), hasPin: Boolean(trip.pinHash), trip: { id: trip.id, code: trip.code, name: trip.name, title: trip.name } });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/trips/:id/pin/verify', (req, res, next) => {
    try {
      const trip = requireTrip(req, res);
      if (!trip.pinHash) return ok(res, { ok: true, locked: false, unlocked: true, token: null });
      const key = clientKey(req, trip.id);
      if (!auth.allowAttempt(key)) {
        res.set('Retry-After', '60');
        return res.status(429).json({ error: '시도가 너무 많아요. 1분 뒤에 다시 해 주세요.', code: 'PIN_TOO_MANY' });
      }
      if (!verifyPin(req.body && req.body.pin, trip.pinHash, trip.pinSalt)) {
        auth.noteFailure(key);
        return res.status(401).json({ error: '비밀번호가 맞지 않아요.', code: 'PIN_WRONG' });
      }
      auth.noteSuccess(key);
      const token = auth.issueFor(req, trip, store.snapshot().trips);
      res.set('Set-Cookie', pinCookie(token, req));
      return ok(res, { ok: true, locked: true, unlocked: true, token, expiresInDays: Math.round(auth.tokenTtlMs / 86400000) });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/trips/:id/pin/setup', async (req, res, next) => {
    try {
      const pinValue = req.body && req.body.pin;
      if (!PIN_RE.test(String(pinValue == null ? '' : pinValue))) {
        throw new PinError(400, '비밀번호는 4자리 숫자로 정해 주세요.', 'PIN_FORMAT');
      }
      const rec = makePinRecord(pinValue);
      const trip = await store.write((state) => {
        const t = state.trips.find((x) => x.id === req.params.id) || state.trips.find((x) => x.code === String(req.params.id).toUpperCase());
        if (!t) throw new HttpError(404, '여행을 찾을 수 없습니다.');
        if (t.pinHash) throw new PinError(409, '이미 이 여행에 비밀번호가 있어요.', 'PIN_ALREADY_SET');
        t.pinHash = rec.pinHash;
        t.pinSalt = rec.pinSalt;
        t.pinVersion = 1;
        t.pinLegacy = false;
        stamp(t); // 다른 기기도 바뀐 잠금 상태를 받아 보게
        return t;
      });
      const token = auth.issueFor(req, trip, store.snapshot().trips);
      res.set('Set-Cookie', pinCookie(token, req));
      return ok(res, { ok: true, locked: true, unlocked: true, token, expiresInDays: Math.round(auth.tokenTtlMs / 86400000) });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/trips/:id/pin/change', async (req, res, next) => {
    try {
      const body = req.body || {};
      const key = clientKey(req, req.params.id);
      const tripNow = requireTrip(req, res);
      if (!tripNow.pinHash) throw new PinError(400, '아직 비밀번호가 없어요. 먼저 설정해 주세요.', 'PIN_NOT_SET');
      if (!auth.allowAttempt(key)) {
        res.set('Retry-After', '60');
        return res.status(429).json({ error: '시도가 너무 많아요. 1분 뒤에 다시 해 주세요.', code: 'PIN_TOO_MANY' });
      }
      if (!verifyPin(body.currentPin, tripNow.pinHash, tripNow.pinSalt)) {
        auth.noteFailure(key);
        throw new PinError(401, '현재 비밀번호가 맞지 않아요.', 'PIN_WRONG');
      }
      if (!PIN_RE.test(String(body.pin == null ? '' : body.pin))) {
        throw new PinError(400, '새 비밀번호는 4자리 숫자로 정해 주세요.', 'PIN_FORMAT');
      }
      auth.noteSuccess(key);
      const rec = makePinRecord(body.pin);
      const trip = await store.write((state) => {
        const t = state.trips.find((x) => x.id === tripNow.id);
        if (!t) throw new HttpError(404, '여행을 찾을 수 없습니다.');
        t.pinHash = rec.pinHash;
        t.pinSalt = rec.pinSalt;
        t.pinVersion = pinVersionOf(t) + 1; // 이 여행의 예전 토큰만 무효 (다른 여행은 그대로)
        t.pinLegacy = false;
        stamp(t);
        return t;
      });
      const token = auth.issueFor(req, trip, store.snapshot().trips);
      res.set('Set-Cookie', pinCookie(token, req));
      return ok(res, { ok: true, locked: true, unlocked: true, token, expiresInDays: Math.round(auth.tokenTtlMs / 86400000) });
    } catch (err) {
      next(err);
    }
  });

  // ── 여행 데이터 잠금: 비밀번호가 있는 여행은 그 여행을 연 토큰이 있어야 한다 ──
  //    (위의 pin API 는 여기보다 먼저 등록되어 잠금 없이 동작한다)
  app.use('/api/trips/:id', (req, res, next) => {
    let trip;
    try {
      trip = requireTrip(req, res);
    } catch (err) {
      return next(err);
    }
    if (trip.pinHash && !auth.isUnlocked(req, trip)) {
      // 초대 링크로 들어온 사람에게도 "어느 여행인지"만은 알려 줘야 비밀번호 화면에 이름을 띄울 수 있다
      return res.status(401).json({
        error: '입장 비밀번호가 필요해요.',
        code: 'PIN_REQUIRED',
        tripId: trip.id,
        trip: { id: trip.id, code: trip.code, name: trip.name, title: trip.name, startDate: trip.startDate, endDate: trip.endDate },
      });
    }
    req.trip = trip;
    return next();
  });

  // ── 네이버 환율 ───────────────────────────────────────────
  app.get('/api/exchange-rate', async (req, res, next) => {
    const currency = String(req.query.currency || '').trim().toUpperCase();
    try {
      if (!CURRENCIES.includes(currency)) {
        throw new HttpError(400, `지원하지 않는 통화예요. (${CURRENCIES.join(', ')})`);
      }
      const found = await rateLookup(currency);
      res.set('Cache-Control', 'no-store');
      ok(res, {
        ok: true,
        currency,
        rate: found.rate, // 1단위 = ?원 (앱에 적용하는 값)
        unitRate: found.quotedRate, // 네이버 고시 그대로 (100 JPY = 843.08원 등)
        baseUnit: found.baseUnit,
        source: 'naver',
        fetchedAt: new Date().toISOString(),
        quotedAt: found.quotedAt || null,
      });
    } catch (err) {
      if (err instanceof HttpError) return next(err);
      if (err instanceof RateLookupError) {
        return res.status(502).json({
          ok: false,
          error: '네이버에서 환율을 불러오지 못했어요. 잠시 뒤 다시 시도하거나 직접 입력해 주세요.',
        });
      }
      return next(err);
    }
  });

  // ── 여행 목록/생성 ────────────────────────────────────────
  app.get('/api/trips', (req, res) => {
    // 목록에는 "이 기기에서 열 수 있는 여행"만 보인다 — 잠긴 여행은 그 여행의 비밀번호를 넣거나
    // 초대 받아 들어온 사람에게만 보인다(아직 비밀번호가 없는 여행은 누구나 보인다).
    const trips = store.snapshot().trips
      .filter((t) => !t.pinHash || auth.isUnlocked(req, t))
      .map((t) => ({ ...summary(t), unlocked: true }))
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    ok(res, { trips });
  });

  app.post('/api/trips', async (req, res, next) => {
    try {
      const trip = await store.write((state) => {
        const t = createTrip(req.body, state.trips);
        state.trips.push(t);
        return t;
      });
      // 만든 사람은 바로 그 여행을 연 상태로 들어간다 (비밀번호를 정했다면 다시 묻지 않음)
      let token = null;
      if (trip.pinHash) {
        token = auth.issueFor(req, trip, store.snapshot().trips);
        res.set('Set-Cookie', pinCookie(token, req));
      }
      ok(res, { ...toClient(trip), unlocked: true, token }, 201);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/trips/:id', (req, res, next) => {
    try {
      const trip = requireTrip(req, res);
      const since = Number(req.query.version);
      if (Number.isFinite(since) && since === trip.version) {
        return ok(res, { unchanged: true, version: trip.version, updatedAt: trip.updatedAt });
      }
      ok(res, toClient(trip));
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/trips/:id/poll', (req, res, next) => {
    try {
      const trip = requireTrip(req, res);
      const since = Number(req.query.version);
      if (Number.isFinite(since) && since === trip.version) {
        return ok(res, { unchanged: true, version: trip.version, updatedAt: trip.updatedAt });
      }
      ok(res, toClient(trip));
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/trips/:id', async (req, res, next) => {
    try {
      const result = await store.write((state) => {
        const trip = state.trips.find((t) => t.id === req.params.id) || state.trips.find((t) => t.code === String(req.params.id).toUpperCase());
        if (!trip) throw new HttpError(404, '여행을 찾을 수 없습니다.');
        const prevRate = Number(trip.exchangeRate) || 0;
        // 이미 정산을 마친 여행: 환율이 바뀌기 전에 지출 환율을 고정하지 않았던(예전 데이터) 외화 지출은
        // 바뀌기 직전 환율로 고정해, 화면에 보이던 정산 금액이 흔들리지 않게 한다.
        const settledBefore = Array.isArray(trip.settlements) && trip.settlements.length > 0;
        const patch = tripPatch(trip, req.body);
        const rateChanged = patch.exchangeRate != null && patch.exchangeRate !== prevRate;
        Object.assign(trip, patch);
        if (settledBefore && rateChanged) lockMissingExpenseRates(trip, prevRate);
        stamp(trip);
        return trip;
      });
      ok(res, toClient(result));
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/trips/:id', async (req, res, next) => {
    try {
      const removed = await store.write((state) => {
        const idx = state.trips.findIndex((t) => t.id === req.params.id || t.code === String(req.params.id).toUpperCase());
        if (idx < 0) throw new HttpError(404, '여행을 찾을 수 없습니다.');
        const [trip] = state.trips.splice(idx, 1);
        return trip;
      });
      // 여행을 지우면 그 여행의 사진 파일도 함께 지운다(볼륨에 남기지 않음)
      await photos.removeTrip(removed.id);
      ok(res, { ok: true });
    } catch (err) {
      next(err);
    }
  });

  // ── 참여자 ───────────────────────────────────────────────
  app.get('/api/trips/:id/participants', (req, res, next) => {
    try {
      const trip = requireTrip(req, res);
      ok(res, { participants: trip.participants });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/trips/:id/participants', async (req, res, next) => {
    try {
      const trip = await store.write((state) => {
        const t = state.trips.find((x) => x.id === req.params.id) || state.trips.find((x) => x.code === String(req.params.id).toUpperCase());
        if (!t) throw new HttpError(404, '여행을 찾을 수 없습니다.');
        if (t.participants.length >= MAX_PARTICIPANTS) throw new HttpError(400, `참여자는 ${MAX_PARTICIPANTS}명까지 추가할 수 있어요.`);
        const p = participantInput(req.body, { id: newId('ptc'), type: (req.body && req.body.type) || 'person', name: '', adults: 1, kids: 0 });
        t.participants.push(p);
        stamp(t);
        return t;
      });
      ok(res, toClient(trip), 201);
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/trips/:id/participants/:pid', async (req, res, next) => {
    try {
      const trip = await store.write((state) => {
        const t = state.trips.find((x) => x.id === req.params.id) || state.trips.find((x) => x.code === String(req.params.id).toUpperCase());
        if (!t) throw new HttpError(404, '여행을 찾을 수 없습니다.');
        const idx = t.participants.findIndex((p) => p.id === req.params.pid);
        if (idx < 0) throw new HttpError(404, '참여자를 찾을 수 없습니다.');
        const nextP = participantInput(req.body, t.participants[idx]);
        t.participants[idx] = nextP;
        stamp(t);
        return t;
      });
      ok(res, toClient(trip));
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/trips/:id/participants/:pid', async (req, res, next) => {
    try {
      const trip = await store.write((state) => {
        const t = state.trips.find((x) => x.id === req.params.id) || state.trips.find((x) => x.code === String(req.params.id).toUpperCase());
        if (!t) throw new HttpError(404, '여행을 찾을 수 없습니다.');
        const idx = t.participants.findIndex((p) => p.id === req.params.pid);
        if (idx < 0) throw new HttpError(404, '참여자를 찾을 수 없습니다.');
        if (t.participants.length <= 2) throw new HttpError(400, '참여자는 최소 2명이 남아야 해요.');

        const pid = req.params.pid;
        const payerCount = t.expenses.filter((e) => e.payerId === pid).length;
        const splitCount = t.expenses.filter(
          (e) => (e.split.mode === 'select' && (e.split.participantIds || []).includes(pid)) || (e.split.mode === 'custom' && e.split.amounts && e.split.amounts[pid])
        ).length;
        const reassignTo = String(req.query.reassignTo || '');
        if ((payerCount || splitCount) && !reassignTo) {
          throw new HttpError(409, '이 참여자가 들어간 지출이 있어요. 지출을 넘길 참여자를 골라 주세요.', {
            code: 'PARTICIPANT_IN_USE',
            usage: { payerCount, splitCount },
            participant: t.participants[idx],
          });
        }
        if (reassignTo && !t.participants.some((p) => p.id === reassignTo && p.id !== pid)) {
          throw new HttpError(400, '지출을 넘길 참여자를 찾을 수 없습니다.');
        }
        if (reassignTo) {
          for (const e of t.expenses) {
            if (e.payerId === pid) e.payerId = reassignTo;
            if (e.split.mode === 'select' && (e.split.participantIds || []).includes(pid)) {
              const list = new Set(e.split.participantIds.filter((x) => x !== pid));
              list.add(reassignTo);
              e.split.participantIds = [...list];
            }
            if (e.split.mode === 'custom' && e.split.amounts && e.split.amounts[pid]) {
              e.split.amounts[reassignTo] = (e.split.amounts[reassignTo] || 0) + e.split.amounts[pid];
              delete e.split.amounts[pid];
            }
          }
        }
        t.participants.splice(idx, 1);
        stamp(t);
        return t;
      });
      ok(res, toClient(trip));
    } catch (err) {
      next(err);
    }
  });

  // ── 지출 ─────────────────────────────────────────────────
  app.post('/api/trips/:id/expenses', async (req, res, next) => {
    try {
      const trip = await store.write((state) => {
        const t = state.trips.find((x) => x.id === req.params.id) || state.trips.find((x) => x.code === String(req.params.id).toUpperCase());
        if (!t) throw new HttpError(404, '여행을 찾을 수 없습니다.');
        const data = expenseInput(req.body, null, t.participants);
        const ts = new Date().toISOString();
        t.expenses.push({ id: newId('exp'), ...data, createdAt: ts, updatedAt: ts });
        stamp(t);
        return t;
      });
      ok(res, toClient(trip), 201);
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/trips/:id/expenses/:eid', async (req, res, next) => {
    try {
      const trip = await store.write((state) => {
        const t = state.trips.find((x) => x.id === req.params.id) || state.trips.find((x) => x.code === String(req.params.id).toUpperCase());
        if (!t) throw new HttpError(404, '여행을 찾을 수 없습니다.');
        const e = t.expenses.find((x) => x.id === req.params.eid);
        if (!e) throw new HttpError(404, '지출을 찾을 수 없습니다.');
        Object.assign(e, expenseInput(req.body, e, t.participants), { updatedAt: new Date().toISOString() });
        stamp(t);
        return t;
      });
      ok(res, toClient(trip));
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/trips/:id/expenses/:eid', async (req, res, next) => {
    try {
      const trip = await store.write((state) => {
        const t = state.trips.find((x) => x.id === req.params.id) || state.trips.find((x) => x.code === String(req.params.id).toUpperCase());
        if (!t) throw new HttpError(404, '여행을 찾을 수 없습니다.');
        const idx = t.expenses.findIndex((x) => x.id === req.params.eid);
        if (idx < 0) throw new HttpError(404, '지출을 찾을 수 없습니다.');
        t.expenses.splice(idx, 1);
        stamp(t);
        return t;
      });
      ok(res, toClient(trip));
    } catch (err) {
      next(err);
    }
  });

  // ── 송금 기록(정산 완료) ───────────────────────────────
  // 정산 탭의 송금 안내에서 '정산'을 누르면 그 송금을 기록한다.
  // 기록된 금액은 차액 계산에서 빼고(이미 보냈으므로), 남은 차액만 다시 계산된다.
  app.post('/api/trips/:id/settlements', async (req, res, next) => {
    try {
      const trip = await store.write((state) => {
        const t = state.trips.find((x) => x.id === req.params.id) || state.trips.find((x) => x.code === String(req.params.id).toUpperCase());
        if (!t) throw new HttpError(404, '여행을 찾을 수 없습니다.');
        const data = settlementInput(req.body, t.participants);
        if (!Array.isArray(t.settlements)) t.settlements = [];
        t.settlements.push({ id: newId('stl'), ...data, createdAt: new Date().toISOString() });
        // 정산 완료 시점의 환율을 외화 지출에 고정 — 나중에 환율을 바꿔도 정산 금액이 흔들리지 않는다.
        lockMissingExpenseRates(t, t.exchangeRate);
        stamp(t);
        return t;
      });
      ok(res, toClient(trip), 201);
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/trips/:id/settlements/:sid', async (req, res, next) => {
    try {
      const trip = await store.write((state) => {
        const t = state.trips.find((x) => x.id === req.params.id) || state.trips.find((x) => x.code === String(req.params.id).toUpperCase());
        if (!t) throw new HttpError(404, '여행을 찾을 수 없습니다.');
        const list = Array.isArray(t.settlements) ? t.settlements : [];
        const idx = list.findIndex((s) => s.id === req.params.sid);
        if (idx < 0) throw new HttpError(404, '송금 기록을 찾을 수 없습니다.');
        list.splice(idx, 1);
        t.settlements = list;
        // 정산 완료를 취소하면 그 시점에 고정했던 환율을 다시 풀어 최신 환율이 반영되게 한다.
        // 남은 정산 완료가 있으면 그 뒤에 추가된 지출만 푼다(이미 정산된 지출은 그대로).
        if (!list.length) {
          releaseExpenseRates(t);
        } else {
          const latest = list.reduce((max, s) => {
            const at = String((s && s.createdAt) || '');
            return at > max ? at : max;
          }, '');
          if (latest) releaseExpenseRates(t, { after: latest });
        }
        stamp(t);
        return t;
      });
      ok(res, toClient(trip));
    } catch (err) {
      next(err);
    }
  });

  // ── 일정 ─────────────────────────────────────────────────
  // 일정 텍스트 붙여넣기 — 미리보기(파싱만)와 한 번에 등록(bulk).
  // 파서는 브라우저와 같은 파일(lib/itinerary-parser.js)을 써서 결과가 같습니다.
  app.post('/api/trips/:id/itinerary/parse', (req, res, next) => {
    try {
      const trip = requireTrip(req, res);
      const text = String((req.body && req.body.text) || '').trim();
      if (!text) throw new HttpError(400, '붙여넣은 일정이 비어 있어요.');
      if (text.length > 20000) throw new HttpError(400, '일정은 한 번에 20,000자까지 붙여넣을 수 있어요.');
      const parsed = parseItinerary(text, { startDate: trip.startDate, endDate: trip.endDate });
      ok(res, { ok: true, items: parsed.items, stats: parsed.stats });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/trips/:id/itinerary/bulk', async (req, res, next) => {
    try {
      const body = req.body || {};
      const raw = Array.isArray(body.items) ? body.items : null;
      if (!raw) throw new HttpError(400, '등록할 일정 목록이 필요해요.');
      if (!raw.length) throw new HttpError(400, '등록할 일정이 없어요. 미리보기에서 반영할 일정을 골라 주세요.');
      if (raw.length > 300) throw new HttpError(400, '일정은 한 번에 300개까지 등록할 수 있어요.');
      const result = await store.write((state) => {
        const t = state.trips.find((x) => x.id === req.params.id) || state.trips.find((x) => x.code === String(req.params.id).toUpperCase());
        if (!t) throw new HttpError(404, '여행을 찾을 수 없습니다.');
        const ts = new Date().toISOString();
        const items = raw.map((item, i) => {
          try {
            return { id: newId('itn'), ...itineraryInput(item, null), photos: [], createdAt: ts, updatedAt: ts };
          } catch (err) {
            if (err instanceof HttpError) throw new HttpError(400, `${i + 1}번째 일정: ${err.message}`);
            throw err;
          }
        });
        const removed = [];
        if (body.replaceExisting === true) {
          for (const old of t.itinerary || []) removed.push(...itemPhotos(old));
          t.itinerary = items;
          // 지우고 새로 채운 날은 시간 순서대로 order 0,1,2…
          for (const day of new Set(items.map((i) => i.day))) normalizeDayOrders(t, day);
        } else {
          // 이미 순서를 바꿔 둔 날이면 그 뒤에 붙이고, 예전 날은 지금처럼 시간 순서로 놓는다
          for (const day of new Set(items.map((i) => i.day))) {
            const before = (t.itinerary || []).filter((x) => Number(x.day) === Number(day));
            if (dayIsOrdered(before)) {
              let next = nextOrderInDay(t, day);
              for (const it of items) if (Number(it.day) === Number(day)) it.order = next++;
            }
          }
          t.itinerary = [...(t.itinerary || []), ...items];
          for (const day of new Set(items.map((i) => i.day))) normalizeDayOrders(t, day);
        }
        stamp(t);
        return { trip: t, removed };
      });
      // ‘지우고 새로 채우기’로 사라진 일정의 사진 파일도 함께 지운다
      await photos.removeMany(result.trip.id, result.removed);
      ok(res, { ...toClient(result.trip), added: raw.length, replaced: body.replaceExisting === true }, 201);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/trips/:id/itinerary', async (req, res, next) => {
    try {
      const result = await store.write((state) => {
        const t = state.trips.find((x) => x.id === req.params.id) || state.trips.find((x) => x.code === String(req.params.id).toUpperCase());
        if (!t) throw new HttpError(404, '여행을 찾을 수 없습니다.');
        const body = req.body || {};
        const data = itineraryInput(body, null);
        const ts = new Date().toISOString();
        const item = { id: newId('itn'), ...data, photos: [], createdAt: ts, updatedAt: ts };
        t.itinerary.push(item);
        // 일정 사이의 자리를 눌러 추가(insertAt) — 입력한 시간과 상관없이 그 자리에 넣고 order 를 다시 매긴다
        const insertAt = body.insertAt == null || body.insertAt === '' ? NaN : Number(body.insertAt);
        if (Number.isFinite(insertAt)) {
          const rest = sortDayItems(t.itinerary.filter((x) => Number(x.day) === Number(data.day) && x.id !== item.id));
          const at = Math.max(0, Math.min(rest.length, Math.round(insertAt)));
          rest.splice(at, 0, item);
          rest.forEach((x, i) => { x.order = i; });
        } else if (dayIsOrdered(t.itinerary.filter((x) => Number(x.day) === Number(data.day) && x.id !== item.id))) {
          // 이미 손가락으로 순서를 정해 둔 날 — 시간순으로 되돌리지 않고 그 날 맨 뒤에 붙인다
          item.order = nextOrderInDay(t, data.day);
          normalizeDayOrders(t, data.day);
        }
        stamp(t);
        return { trip: t, item };
      });
      // createdId — 앱이 새 일정에 바로 사진을 올릴 수 있게 만든 항목 id 를 함께 준다
      ok(res, { ...toClient(result.trip), createdId: result.item.id }, 201);
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/trips/:id/itinerary/:iid', async (req, res, next) => {
    try {
      const trip = await store.write((state) => {
        const t = state.trips.find((x) => x.id === req.params.id) || state.trips.find((x) => x.code === String(req.params.id).toUpperCase());
        if (!t) throw new HttpError(404, '여행을 찾을 수 없습니다.');
        const item = t.itinerary.find((x) => x.id === req.params.iid);
        if (!item) throw new HttpError(404, '일정을 찾을 수 없습니다.');
        const oldDay = Number(item.day);
        Object.assign(item, itineraryInput(req.body, item), { updatedAt: new Date().toISOString() });
        const newDay = Number(item.day);
        if (newDay !== oldDay) {
          // 다른 날로 옮긴 일정은 그 날 보이던 순서를 그대로 order 로 굳히고 맨 뒤에 붙인다
          const target = sortDayItems(t.itinerary.filter((x) => Number(x.day) === newDay && x.id !== item.id));
          target.forEach((x, i) => { x.order = i; });
          item.order = target.length;
          if (dayIsOrdered(t.itinerary.filter((x) => Number(x.day) === oldDay))) normalizeDayOrders(t, oldDay);
        } else if (dayIsOrdered(t.itinerary.filter((x) => Number(x.day) === newDay))) {
          normalizeDayOrders(t, newDay);
        }
        stamp(t);
        return t;
      });
      ok(res, toClient(trip));
    } catch (err) {
      next(err);
    }
  });

  // 일정 순서 바꾸기 — 손가락으로 붙잡아 옮기거나 다른 날로 끌어다 놓을 때.
  //   items: [{ id, day, order }]  (옮긴 뒤의 순서를 그대로 보낸다. 시간(time)은 건드리지 않는다)
  app.put('/api/trips/:id/itinerary/reorder', async (req, res, next) => {
    try {
      const raw = req.body && req.body.items;
      if (!Array.isArray(raw) || !raw.length) throw new HttpError(400, '옮길 일정 목록이 필요해요.');
      if (raw.length > 400) throw new HttpError(400, '한 번에 400개까지 옮길 수 있어요.');
      const trip = await store.write((state) => {
        const t = state.trips.find((x) => x.id === req.params.id) || state.trips.find((x) => x.code === String(req.params.id).toUpperCase());
        if (!t) throw new HttpError(404, '여행을 찾을 수 없습니다.');
        const ts = new Date().toISOString();
        const touchedDays = new Set();
        for (const row of raw) {
          const id = String((row && row.id) || '').trim();
          const item = (t.itinerary || []).find((x) => x.id === id);
          if (!item) throw new HttpError(404, '일정을 찾을 수 없습니다.');
          const dayRaw = Number(row.day != null ? row.day : item.day);
          if (!Number.isFinite(dayRaw) || Math.round(dayRaw) < 1 || Math.round(dayRaw) > 60) {
            throw new HttpError(400, '일차는 1~60 사이로 넣어 주세요.');
          }
          const orderRaw = Number(row.order);
          if (!Number.isFinite(orderRaw)) throw new HttpError(400, '옮길 자리가 올바르지 않아요.');
          touchedDays.add(Number(item.day));
          item.day = Math.round(dayRaw);
          item.order = orderRaw;
          item.updatedAt = ts;
          touchedDays.add(item.day);
        }
        // 보낸 순서를 0,1,2… 로 정리한다. 같은 order 가 겹쳐도 요청에 먼저 적힌 일정이 앞에 온다.
        const rank = new Map(raw.map((row, i) => [String((row && row.id) || '').trim(), i]));
        for (const day of touchedDays) {
          const list = (t.itinerary || []).filter((x) => Number(x.day) === day);
          list.sort((a, b) => {
            const ao = Number(a.order);
            const bo = Number(b.order);
            const byOrder = (Number.isFinite(ao) ? ao : Infinity) - (Number.isFinite(bo) ? bo : Infinity);
            if (byOrder) return byOrder;
            const ra = rank.has(a.id) ? rank.get(a.id) : Infinity;
            const rb = rank.has(b.id) ? rank.get(b.id) : Infinity;
            if (ra !== rb) return ra - rb;
            return String(a.time || '99:99').localeCompare(String(b.time || '99:99'));
          });
          list.forEach((it, i) => { it.order = i; });
        }
        stamp(t);
        return t;
      });
      ok(res, toClient(trip));
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/trips/:id/itinerary/:iid', async (req, res, next) => {
    try {
      const result = await store.write((state) => {
        const t = state.trips.find((x) => x.id === req.params.id) || state.trips.find((x) => x.code === String(req.params.id).toUpperCase());
        if (!t) throw new HttpError(404, '여행을 찾을 수 없습니다.');
        const idx = t.itinerary.findIndex((x) => x.id === req.params.iid);
        if (idx < 0) throw new HttpError(404, '일정을 찾을 수 없습니다.');
        const [item] = t.itinerary.splice(idx, 1);
        if (dayIsOrdered(t.itinerary.filter((x) => Number(x.day) === Number(item.day)))) {
          normalizeDayOrders(t, item.day);
        }
        stamp(t);
        return { trip: t, photos: itemPhotos(item) };
      });
      // 일정과 함께 올려 둔 사진 파일도 지운다
      await photos.removeMany(result.trip.id, result.photos);
      ok(res, toClient(result.trip));
    } catch (err) {
      next(err);
    }
  });

  // ── 일정 사진 ────────────────────────────────────────────
  // 사진은 파일로 두고, 일정 항목의 photos 배열에는 메타데이터(id·mime·크기)만 남긴다.
  // 모두 /api/trips/... 아래라 기존 PIN 잠금을 그대로 지킨다(토큰 없이는 업로드·조회·삭제 불가).
  // 올리는 본문은 base64 없이 이미지 바이트 그대로 받는다(Content-Type: image/jpeg 등).
  const photoUpload = express.raw({ type: CONTENTS, limit: MAX_PHOTO_BYTES + 64 * 1024 });

  app.post('/api/trips/:id/itinerary/:iid/photos', photoUpload, async (req, res, next) => {
    try {
      const declared = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (!CONTENTS.includes(declared)) {
        throw new PhotoError(415, 'JPG·PNG·WEBP 사진만 올릴 수 있어요.', 'PHOTO_TYPE');
      }
      const result = await store.write(async (state) => {
        const t = state.trips.find((x) => x.id === req.params.id) || state.trips.find((x) => x.code === String(req.params.id).toUpperCase());
        if (!t) throw new HttpError(404, '여행을 찾을 수 없습니다.');
        const item = (t.itinerary || []).find((x) => x.id === req.params.iid);
        if (!item) throw new HttpError(404, '일정을 찾을 수 없습니다.');
        const list = itemPhotos(item);
        if (list.length >= MAX_PHOTOS_PER_ITEM) {
          throw new HttpError(400, `사진은 일정마다 ${MAX_PHOTOS_PER_ITEM}장까지 올릴 수 있어요.`, { code: 'PHOTO_LIMIT' });
        }
        const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const photo = await photos.save(t.id, buffer, req.headers['content-type'], { width: req.query.w, height: req.query.h });
        list.push(photo);
        stamp(t);
        return { trip: t, photo };
      });
      ok(res, { ...toClient(result.trip), photo: result.photo }, 201);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/trips/:id/itinerary/:iid/photos/:pid', (req, res, next) => {
    try {
      const trip = requireTrip(req, res);
      const item = (trip.itinerary || []).find((x) => x.id === req.params.iid);
      if (!item) throw new HttpError(404, '일정을 찾을 수 없습니다.');
      const photo = itemPhotos(item).find((p) => p.id === req.params.pid);
      if (!photo || !MIME_EXT[photo.mime]) throw new HttpError(404, '사진을 찾을 수 없습니다.');
      res.sendFile(
        photos.fileFor(trip.id, photo),
        { headers: { 'Content-Type': photo.mime, 'Cache-Control': 'private, max-age=604800' } },
        (err) => {
          if (!err) return;
          if (res.headersSent) return;
          next(err.code === 'ENOENT' ? new HttpError(404, '사진 파일을 찾을 수 없습니다.') : err);
        }
      );
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/trips/:id/itinerary/:iid/photos/:pid', async (req, res, next) => {
    try {
      const result = await store.write((state) => {
        const t = state.trips.find((x) => x.id === req.params.id) || state.trips.find((x) => x.code === String(req.params.id).toUpperCase());
        if (!t) throw new HttpError(404, '여행을 찾을 수 없습니다.');
        const item = (t.itinerary || []).find((x) => x.id === req.params.iid);
        if (!item) throw new HttpError(404, '일정을 찾을 수 없습니다.');
        const list = itemPhotos(item);
        const idx = list.findIndex((p) => p.id === req.params.pid);
        if (idx < 0) throw new HttpError(404, '사진을 찾을 수 없습니다.');
        const [photo] = list.splice(idx, 1);
        stamp(t);
        return { trip: t, photo };
      });
      await photos.remove(result.trip.id, result.photo);
      ok(res, toClient(result.trip));
    } catch (err) {
      next(err);
    }
  });

  // ── 정적 파일 / 페이지 라우팅 ─────────────────────────────
  // 일정 텍스트 파서 — 브라우저(오프라인 미리보기 포함)와 서버가 같은 파일을 쓴다.
  app.get('/itinerary-parser.js', (req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.type('application/javascript; charset=utf-8');
    res.sendFile(path.join(__dirname, 'lib', 'itinerary-parser.js'));
  });

  app.get(['/', '/t/:code'], (req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });

  app.use(
    express.static(PUBLIC_DIR, {
      setHeaders(res, filePath) {
        if (filePath.endsWith('sw.js') || filePath.endsWith('index.html')) res.setHeader('Cache-Control', 'no-cache');
        // 폰트는 내용이 바뀌지 않으므로 길게 캐시(파일명이 곧 버전)
        else if (filePath.includes(`${path.sep}fonts${path.sep}`)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      },
    })
  );

  app.use('/api', (req, res) => res.status(404).json({ error: '없는 API 입니다.' }));

  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: err.message, code: err.code, ...(err.details || {}) });
    }
    if (err instanceof PinError) {
      return res.status(err.status).json({ error: err.message, code: err.code });
    }
    if (err instanceof PhotoError) {
      return res.status(err.status).json({ error: err.message, code: err.code });
    }
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ error: '사진은 한 장에 4MB까지 올릴 수 있어요.', code: 'PHOTO_TOO_LARGE' });
    }
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: '요청 형식이 올바르지 않습니다.' });
    }
    console.error('[error]', err);
    return res.status(500).json({ error: '서버에 문제가 생겼어요. 잠시 뒤 다시 시도해 주세요.' });
  });

  return app;
}

async function start() {
  const store = new JsonStore(DATA_DIR);
  await store.load();
  if (!store.snapshot().trips.length) {
    await store.write((state) => {
      state.trips.push(seedTrip());
    });
  }
  // 지난 실행에서 남은 사진 찌꺼기(여행·일정이 사라진 파일)를 한 번 정리한다
  try {
    const cleaned = await createPhotoStore(DATA_DIR).sweep(store.snapshot().trips);
    if (cleaned) console.log(`[family-trip] 쓰이지 않는 사진 파일 ${cleaned}개를 정리했어요.`);
  } catch (err) {
    console.warn('[family-trip] 사진 정리를 건너뛰었어요:', err.message);
  }
  const pin = new TripPinAuth({ dataDir: DATA_DIR });
  // 예전(v21 이하) 전역 비밀번호가 남아 있으면 가장 먼저 만든 여행의 비밀번호로 옮긴다.
  // 이미 잠금을 푼 기기의 예전 토큰은 그 여행 하나만 계속 열 수 있다.
  try {
    const migrated = await migrateLegacyPin({ store, dataDir: DATA_DIR, envPin: process.env.APP_PIN });
    if (migrated.migrated) console.log(`[family-trip] 예전 입장 비밀번호를 여행 ${migrated.code} 로 옮겼어요.`);
  } catch (err) {
    console.warn('[family-trip] 예전 비밀번호 옮기기를 건너뛰었어요:', err.message);
  }
  const lockedCount = store.snapshot().trips.filter((t) => t.pinHash).length;
  console.log(`[family-trip] 여행 ${store.snapshot().trips.length}개 · 비밀번호 잠금 ${lockedCount}개`);
  const app = createApp(store, { pin });
  const server = app.listen(PORT, () => {
    console.log(`[family-trip] http://localhost:${PORT}  (data: ${DATA_DIR})`);
  });
  return { app, server, store };
}

if (require.main === module) {
  start().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { createApp, start };
