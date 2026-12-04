'use strict';
/**
 * 여행별 4자리 입장 비밀번호(PIN) — 해시·검증·세션 토큰.
 *
 *  · PIN 은 여행(trip)마다 따로 있습니다. 평문은 어디에도 저장하지 않고
 *    DATA_DIR/trips.json 의 trip.pinHash / trip.pinSalt(scrypt 해시·솔트)만 남깁니다.
 *  · 토큰 하나에 "이 브라우저에서 연 여행들"을 함께 담습니다({ tripId: pinVersion }).
 *    그래서 여행 A 를 풀어도 여행 B 는 그대로 잠겨 있고, 한 브라우저에서 여러 여행을
 *    각자 비밀번호로 열어 둘 수 있습니다. 여행의 비밀번호를 바꾸면 그 여행의 pinVersion 이
 *    올라가 그 여행의 예전 토큰만 무효가 됩니다(다른 여행은 그대로).
 *  · 토큰은 서버 비밀키(DATA_DIR/pin-secret.json, 0600)로 HMAC 서명하고 90일 동안 유효합니다.
 *  · 예전 버전(v21 이하)의 전역 pin.json 비밀번호는 가장 먼저 만든 여행으로 옮깁니다
 *    (migrateLegacyPin). 그때 발급되던 예전 토큰(p1.…)은 그 여행 하나만 열 수 있게
 *    계속 인정합니다 — 이미 잠금을 푼 기기는 비밀번호를 다시 넣지 않아도 됩니다.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const PIN_RE = /^\d{4}$/;
const TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90일 — 한 번 입력하면 계속 열려 있게
const SCRYPT_KEYLEN = 32;
const TOKEN_VERSION = 2;
const MAX_TRIPS_PER_TOKEN = 30;

class PinError extends Error {
  constructor(status, message, code) {
    super(message);
    this.name = 'PinError';
    this.status = status;
    this.code = code;
  }
}

function newSalt() {
  return crypto.randomBytes(16).toString('hex');
}

function hashPin(pin, salt) {
  return crypto.scryptSync(String(pin), String(salt), SCRYPT_KEYLEN).toString('hex');
}

/** PIN 하나를 해시·솔트로 (저장용) */
function makePinRecord(pin) {
  if (!PIN_RE.test(String(pin == null ? '' : pin))) {
    throw new PinError(400, '비밀번호는 4자리 숫자로 정해 주세요.', 'PIN_FORMAT');
  }
  const salt = newSalt();
  return { pinSalt: salt, pinHash: hashPin(pin, salt) };
}

/** 저장된 해시와 비교 */
function verifyPin(pin, hash, salt) {
  const value = String(pin == null ? '' : pin);
  if (!PIN_RE.test(value) || !hash || !salt) return false;
  return safeEqual(hashPin(value, salt), hash);
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const unb64u = (str) => Buffer.from(String(str), 'base64url');

/** 여행의 pinVersion — 없으면 1 */
const pinVersionOf = (trip) => {
  const v = Number(trip && trip.pinVersion);
  return Number.isFinite(v) && v > 0 ? Math.round(v) : 1;
};

class TripPinAuth {
  constructor({ dataDir, secret, tokenTtlMs } = {}) {
    this.dir = path.resolve(dataDir || path.join(process.cwd(), 'data'));
    this.file = path.join(this.dir, 'pin-secret.json');
    this.tokenTtlMs = Number(tokenTtlMs) > 0 ? Number(tokenTtlMs) : TOKEN_TTL_MS;
    this.secret = this._loadSecret(secret);
    this.failures = new Map(); // `${ip}:${tripId}` → [실패 시각]
  }

  _loadSecret(secret) {
    const given = String(secret || process.env.PIN_SECRET || '').trim();
    if (given) return crypto.createHash('sha256').update(`trip-helper-token-v2|${given}`).digest();
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (parsed && typeof parsed.secret === 'string' && parsed.secret.length >= 32) {
        return Buffer.from(parsed.secret, 'hex');
      }
    } catch { /* 없으면 새로 만든다 */ }
    const raw = crypto.randomBytes(32).toString('hex');
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify({ secret: raw, createdAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
    } catch (err) {
      console.warn('[pin] 토큰 비밀키를 저장하지 못했어요(재시작하면 다시 로그인):', err.message);
    }
    return Buffer.from(raw, 'hex');
  }

  _sign(payload) {
    return b64u(crypto.createHmac('sha256', this.secret).update(payload).digest());
  }

  /** 열어 둔 여행 지도({ tripId: pinVersion })로 서명 토큰을 만든다 */
  issue(map) {
    const now = Date.now();
    const clean = {};
    const entries = Object.entries(map && typeof map === 'object' ? map : {})
      .filter(([id, ver]) => id && Number.isFinite(Number(ver)))
      .slice(-MAX_TRIPS_PER_TOKEN);
    for (const [id, ver] of entries) clean[id] = Math.round(Number(ver));
    const payload = b64u(JSON.stringify({ v: TOKEN_VERSION, t: clean, exp: now + this.tokenTtlMs }));
    return `t1.${payload}.${this._sign(payload)}`;
  }

  /** 토큰 → { tripId: pinVersion } (형식·서명·만료가 맞지 않으면 {}) */
  read(token) {
    const parts = String(token || '').split('.');
    if (parts.length !== 3 || parts[0] !== 't1') return {};
    const [, payload, sig] = parts;
    if (!safeEqual(sig, this._sign(payload))) return {};
    try {
      const data = JSON.parse(unb64u(payload).toString('utf8'));
      if (!data || data.v !== TOKEN_VERSION || !Number.isFinite(data.exp) || data.exp <= Date.now()) return {};
      return data.t && typeof data.t === 'object' ? data.t : {};
    } catch {
      return {};
    }
  }

  /** 요청에서 토큰을 찾는다 — 헤더(앱·API 테스트) → 쿠키(브라우저) */
  tokenFrom(req) {
    const headers = (req && req.headers) || {};
    const header = headers['x-trip-pin-token'] || headers['x-trip-tokens'];
    if (header) return String(header).split(',')[0].trim();
    const auth = String(headers.authorization || '');
    const bearer = auth.match(/^Bearer\s+(.+)$/i);
    if (bearer) return bearer[1].trim();
    const raw = String(headers.cookie || '');
    for (const part of raw.split(';')) {
      const i = part.indexOf('=');
      if (i < 0) continue;
      if (part.slice(0, i).trim() === 'trip_pin') {
        try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return part.slice(i + 1).trim(); }
      }
    }
    return '';
  }

  /**
   * 예전(전역) 비밀번호 토큰 — pin.json 해시를 그대로 물려받은 여행 하나만 열 수 있다.
   * pinVersion 이 1인 동안(아직 그 여행의 비밀번호를 바꾸지 않았을 때)만 인정한다.
   */
  checkLegacyToken(token, trip) {
    if (!trip || !trip.pinHash || !trip.pinSalt) return false;
    if (!trip.pinLegacy) return false;
    if (pinVersionOf(trip) !== 1) return false;
    const parts = String(token || '').split('.');
    if (parts.length !== 3 || parts[0] !== 'p1') return false;
    const [, payload, sig] = parts;
    const secret = crypto.createHash('sha256').update(`trip-helper-pin-v1|file:${trip.pinSalt}:${trip.pinHash}`).digest();
    const expected = b64u(crypto.createHmac('sha256', secret).update(payload).digest());
    if (!safeEqual(sig, expected)) return false;
    try {
      const data = JSON.parse(unb64u(payload).toString('utf8'));
      if (!data || data.v !== 1 || !Number.isFinite(data.exp)) return false;
      return data.exp > Date.now();
    } catch {
      return false;
    }
  }

  /** 이 요청이 이 여행을 열 수 있는가 */
  isUnlocked(req, trip) {
    if (!trip || !trip.pinHash) return true;
    const token = this.tokenFrom(req);
    const map = this.read(token);
    if (Number(map[trip.id]) === pinVersionOf(trip)) return true;
    return this.checkLegacyToken(token, trip);
  }

  /** 이 여행을 연 상태로 토큰을 새로 발급한다(이미 연 다른 여행도 함께 유지) */
  issueFor(req, trip, trips = []) {
    const token = this.tokenFrom(req);
    const map = { ...this.read(token) };
    // 예전(p1.) 토큰으로 열려 있던 여행도 새 토큰에 옮겨 담아, 다른 여행의 비밀번호를 정해도 다시 묻지 않게
    for (const t of trips || []) {
      if (t && t.pinHash && !(t.id in map) && this.checkLegacyToken(token, t)) map[t.id] = pinVersionOf(t);
    }
    map[trip.id] = pinVersionOf(trip);
    return this.issue(map);
  }

  status(req, trip) {
    const locked = Boolean(trip && trip.pinHash);
    return { locked, unlocked: !locked || this.isUnlocked(req, trip) };
  }

  // ── 무차별 대입 완화 (같은 IP·여행 1분에 10회 실패하면 잠시 막음) ──
  _recent(key) {
    const now = Date.now();
    const list = (this.failures.get(key) || []).filter((t) => now - t < 60 * 1000);
    this.failures.set(key, list);
    return list;
  }

  allowAttempt(key) {
    return this._recent(key).length < 10;
  }

  noteFailure(key) {
    const list = this._recent(key);
    list.push(Date.now());
    this.failures.set(key, list);
  }

  noteSuccess(key) {
    this.failures.delete(key);
  }
}

/**
 * 예전 전역 비밀번호(DATA_DIR/pin.json 또는 APP_PIN)를 여행별 비밀번호로 옮긴다.
 *   · 가장 먼저 만든 여행(createdAt 오름차순 첫 번째)에만 옮긴다 — 나중에 만든 여행은 그대로 열린 상태
 *   · 옮긴 뒤 pin.json 은 pin.json.migrated 로 이름을 바꿔 둔다(지우지 않고, 다시 실행해도 같은 결과)
 *   · 이미 그 여행에 비밀번호가 있으면 옮기지 않는다
 */
async function migrateLegacyPin({ store, dataDir, envPin = process.env.APP_PIN } = {}) {
  const dir = path.resolve(dataDir || (store && store.dir) || path.join(process.cwd(), 'data'));
  const file = path.join(dir, 'pin.json');
  if (!store) return { migrated: false, reason: 'no-store' };
  if (!fs.existsSync(file)) {
    const env = String(envPin == null ? '' : envPin).trim();
    if (PIN_RE.test(env)) return migrateEnvPin({ store, envPin: env });
    return { migrated: false, reason: 'none' };
  }
  let record = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed.salt === 'string' && typeof parsed.hash === 'string' && parsed.salt && parsed.hash) {
      record = { salt: parsed.salt, hash: parsed.hash };
    }
  } catch { /* 깨진 파일 — 옮기지 않는다 */ }
  if (!record) return { migrated: false, reason: 'unreadable' };

  const trips = [...store.snapshot().trips].sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  const oldest = trips[0];
  if (!oldest) return { migrated: false, reason: 'no-trip' };

  let migrated = false;
  if (!oldest.pinHash) {
    await store.write((state) => {
      const t = state.trips.find((x) => x.id === oldest.id);
      if (!t || t.pinHash) return;
      t.pinHash = record.hash;
      t.pinSalt = record.salt;
      t.pinVersion = 1;
      t.pinLegacy = true; // 예전 토큰(p1.…)을 이 여행에 한해 계속 인정
    });
    migrated = true;
  }
  try {
    await fsp.rename(file, `${file}.migrated`);
  } catch { /* 이미 옮겨졌거나 권한 문제 — 다음 실행에서 다시 시도 */ }
  return { migrated, tripId: oldest.id, code: oldest.code, legacy: true };
}

async function migrateEnvPin({ store, envPin }) {
  const trips = [...store.snapshot().trips].sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  const oldest = trips[0];
  if (!oldest) return { migrated: false, reason: 'no-trip' };
  if (oldest.pinHash) return { migrated: false, reason: 'already' };
  const rec = makePinRecord(envPin);
  await store.write((state) => {
    const t = state.trips.find((x) => x.id === oldest.id);
    if (!t || t.pinHash) return;
    t.pinHash = rec.pinHash;
    t.pinSalt = rec.pinSalt;
    t.pinVersion = 1;
  });
  return { migrated: true, tripId: oldest.id, code: oldest.code, legacy: false };
}

module.exports = {
  TripPinAuth,
  PinError,
  PIN_RE,
  TOKEN_TTL_MS,
  newSalt,
  hashPin,
  makePinRecord,
  verifyPin,
  pinVersionOf,
  migrateLegacyPin,
};
