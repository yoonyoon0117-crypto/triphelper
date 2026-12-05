'use strict';
/**
 * 여행 데이터 모델 — 참여자(가족/개인) 목록, 지출, 일정과 검증.
 * 참여자는 2명 이상이면 몇 명이든 되고, 이름·인원을 언제든 바꿀 수 있습니다.
 */
const crypto = require('node:crypto');
const { MODES, settleTrip } = require('./settle');
const { PIN_RE, makePinRecord, pinVersionOf } = require('./pin');

const CURRENCIES = ['EUR', 'USD', 'JPY', 'GBP', 'CHF', 'THB', 'VND', 'TWD', 'SGD', 'AUD', 'CAD', 'CNY', 'HKD', 'PHP', 'TRY', 'AED'];
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const MAX_PARTICIPANTS = 30;

class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
    this.code = details && details.code;
  }
}

const str = (v) => (typeof v === 'string' ? v.trim() : '');
const num = (v) => {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v.trim() !== '') return Number(v.replace(/,/g, ''));
  return NaN;
};

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(5).toString('hex')}`;
}

function newCode() {
  let out = '';
  for (let i = 0; i < 6; i++) out += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return out;
}

function uniqueCode(trips) {
  const used = new Set((trips || []).map((t) => t.code));
  for (let i = 0; i < 50; i++) {
    const c = newCode();
    if (!used.has(c)) return c;
  }
  return `T${Date.now().toString(36).toUpperCase().slice(-5)}`;
}

function isoDate(v, field, { required = true } = {}) {
  const s = str(v);
  if (!s) {
    if (required) throw new HttpError(400, `${field} 날짜가 필요합니다.`);
    return '';
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new HttpError(400, `${field} 날짜 형식이 올바르지 않습니다. (YYYY-MM-DD)`);
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) throw new HttpError(400, `${field} 날짜가 올바르지 않습니다.`);
  return s;
}

function count(v, field, def) {
  if (v == null || v === '') return def;
  const n = num(v);
  if (!Number.isFinite(n)) throw new HttpError(400, `${field}는 숫자로 넣어 주세요.`);
  const i = Math.round(n);
  if (i < 0 || i > 20) throw new HttpError(400, `${field}는 0~20 사이로 넣어 주세요.`);
  return i;
}

/** 참여자(가족/개인) 입력 검증 */
function participantInput(raw, existing) {
  const body = raw || {};
  const base = existing || { id: newId('ptc'), type: 'group', name: '', adults: 2, kids: 0 };
  const type = (body.type || base.type) === 'person' ? 'person' : 'group';
  const name = str(body.name != null ? body.name : base.name);
  if (!name) throw new HttpError(400, '참여자 이름을 적어 주세요.');
  if (name.length > 20) throw new HttpError(400, '참여자 이름은 20자 이내로 적어 주세요.');

  if (type === 'person') {
    return { id: base.id, name, type, adults: 1, kids: 0 };
  }
  const adults = count(body.adults != null ? body.adults : base.adults, '어른 수', 2);
  const kids = count(body.kids != null ? body.kids : base.kids, '아이 수', 0);
  if (adults + kids < 1) throw new HttpError(400, '가족 인원은 어른+아이가 1명 이상이어야 해요.');
  return { id: base.id, name, type, adults, kids };
}

function defaultParticipants(template, friendCount) {
  if (template === 'friends') {
    const n = Math.min(MAX_PARTICIPANTS, Math.max(2, Math.round(Number(friendCount) || 5)));
    return Array.from({ length: n }, (_, i) => ({
      id: newId('ptc'),
      name: `친구 ${i + 1}`,
      type: 'person',
      adults: 1,
      kids: 0,
    }));
  }
  if (template === 'solo') {
    return [
      { id: newId('ptc'), name: '나', type: 'person', adults: 1, kids: 0 },
      { id: newId('ptc'), name: '동행', type: 'person', adults: 1, kids: 0 },
    ];
  }
  return [
    { id: newId('ptc'), name: 'A가족', type: 'group', adults: 2, kids: 2 },
    { id: newId('ptc'), name: 'B가족', type: 'group', adults: 2, kids: 1 },
  ];
}

function normalizeSplit(raw, participants) {
  const body = raw || {};
  const mode = MODES.includes(body.mode) ? body.mode : 'even';
  const ids = new Set(participants.map((p) => p.id));
  const split = { mode };

  if (mode === 'select') {
    const picked = Array.isArray(body.participantIds)
      ? body.participantIds.filter((id) => ids.has(id))
      : [];
    if (!picked.length) throw new HttpError(400, '함께 부담할 참여자를 한 명 이상 골라 주세요.');
    split.participantIds = [...new Set(picked)];
  }

  if (mode === 'custom') {
    const amounts = body.amounts && typeof body.amounts === 'object' ? body.amounts : null;
    if (!amounts) throw new HttpError(400, '참여자별 금액을 넣어 주세요.');
    const clean = {};
    let sum = 0;
    for (const id of ids) {
      const v = num(amounts[id]);
      if (Number.isFinite(v) && v > 0) {
        clean[id] = Math.round(v);
        sum += v;
      }
    }
    if (sum <= 0) throw new HttpError(400, '참여자별 금액을 0보다 크게 넣어 주세요.');
    split.amounts = clean;
  }

  return split;
}

function expenseInput(raw, existing, participants) {
  const base = existing || {};
  const b = raw || {};
  const title = str(b.title != null ? b.title : base.title);
  if (!title) throw new HttpError(400, '지출 항목 이름을 적어 주세요.');
  if (title.length > 60) throw new HttpError(400, '항목 이름은 60자 이내로 적어 주세요.');

  const amount = num(b.amount != null ? b.amount : base.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw new HttpError(400, '금액은 0보다 큰 숫자로 넣어 주세요.');
  if (amount > 1e9) throw new HttpError(400, '금액이 너무 큽니다.');

  const currency = (b.currency || base.currency) === 'base' ? 'base' : 'local';
  const ids = new Set(participants.map((p) => p.id));
  const payerId = (b.payerId != null ? b.payerId : base.payerId);
  if (!ids.has(payerId)) throw new HttpError(400, '결제한 참여자를 골라 주세요.');

  const date = isoDate(b.date != null ? b.date : base.date, '지출');
  const memo = str(b.memo != null ? b.memo : base.memo).slice(0, 300);
  const split = normalizeSplit(b.split || base.split || { mode: 'even' }, participants);
  const sourceItineraryId = b.sourceItineraryId != null ? str(b.sourceItineraryId) : base.sourceItineraryId || null;

  return { title, amount: Math.round(amount * 100) / 100, currency, payerId, date, memo, split, sourceItineraryId };
}

/** 송금 기록(정산 완료) 입력 검증 — 참여자 두 명과 금액만 받는다 */
function settlementInput(raw, participants) {
  const b = raw || {};
  const ids = new Set((participants || []).map((p) => p.id));
  const fromId = str(b.fromId);
  const toId = str(b.toId);
  if (!ids.has(fromId)) throw new HttpError(400, '보낸 참여자를 찾을 수 없습니다.');
  if (!ids.has(toId)) throw new HttpError(400, '받은 참여자를 찾을 수 없습니다.');
  if (fromId === toId) throw new HttpError(400, '같은 참여자에게는 정산을 기록할 수 없어요.');
  const amount = Math.round(num(b.amount));
  if (!Number.isFinite(amount) || amount <= 0) throw new HttpError(400, '정산 금액은 0보다 큰 숫자로 넣어 주세요.');
  if (amount > 1e9) throw new HttpError(400, '금액이 너무 큽니다.');
  return { fromId, toId, amount };
}

/**
 * 한 날(day) 안의 보이는 순서.
 *   · 그 날 모든 일정에 order 가 있으면 order 순서 (손가락으로 옮긴 순서 — 시간이 아니라 그 자리)
 *   · order 가 없던 예전 일정은 지금까지처럼 시간 순서(같은 시간이면 저장된 순서 그대로)
 */
function sortDayItems(list) {
  const rows = (list || []).map((item, index) => ({ item, index }));
  const allOrdered = rows.length > 0 && rows.every(({ item }) => Number.isFinite(Number(item.order)));
  rows.sort((a, b) => {
    if (allOrdered) {
      const byOrder = Number(a.item.order) - Number(b.item.order);
      if (byOrder) return byOrder;
    }
    const byTime = String(a.item.time || '99:99').localeCompare(String(b.item.time || '99:99'));
    if (byTime) return byTime;
    return a.index - b.index; // 같은 시간 — 저장된 순서를 그대로
  });
  return rows.map(({ item }) => item);
}

/** 일정 전체를 날짜(일차) → 그 날의 순서대로 펼친다 */
function sortItinerary(items) {
  const byDay = new Map();
  for (const it of items || []) {
    const day = Number(it.day) || 1;
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(it);
  }
  const out = [];
  for (const day of [...byDay.keys()].sort((a, b) => a - b)) out.push(...sortDayItems(byDay.get(day)));
  return out;
}

const dayIsOrdered = (list) => (list || []).length > 0 && list.every((it) => Number.isFinite(Number(it.order)));

/** 그 날의 order 를 0,1,2… 로 다시 매긴다 (지금 보이는 순서 그대로) */
function normalizeDayOrders(trip, day) {
  const target = Number(day);
  const list = (trip.itinerary || []).filter((it) => Number(it.day) === target);
  sortDayItems(list).forEach((it, i) => { it.order = i; });
  return list.length;
}

/** 그 날에 새로 붙일 때 쓸 다음 order (이미 순서를 정해 둔 날 뒤에 붙이기) */
function nextOrderInDay(trip, day) {
  let max = -1;
  for (const it of trip.itinerary || []) {
    if (Number(it.day) !== Number(day)) continue;
    const o = Number(it.order);
    if (Number.isFinite(o) && o > max) max = o;
  }
  return max + 1;
}

function itineraryInput(raw, existing) {
  const base = existing || {};
  const b = raw || {};
  const place = str(b.place != null ? b.place : base.place);
  if (!place) throw new HttpError(400, '장소 이름을 적어 주세요.');
  if (place.length > 80) throw new HttpError(400, '장소 이름은 80자 이내로 적어 주세요.');

  const dayRaw = num(b.day != null ? b.day : base.day);
  const day = Number.isFinite(dayRaw) ? Math.round(dayRaw) : 1;
  if (day < 1 || day > 60) throw new HttpError(400, '일차는 1~60 사이로 넣어 주세요.');

  const time = str(b.time != null ? b.time : base.time);
  if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new HttpError(400, '시간은 24시간 형식(HH:MM)으로 넣어 주세요.');
  const region = str(b.region != null ? b.region : base.region).slice(0, 30);
  const memo = str(b.memo != null ? b.memo : base.memo).slice(0, 500);
  const mapUrl = str(b.mapUrl != null ? b.mapUrl : base.mapUrl);
  if (mapUrl && !/^https?:\/\//i.test(mapUrl)) throw new HttpError(400, '지도 링크는 http(s) 주소로 넣어 주세요.');
  if (mapUrl.length > 500) throw new HttpError(400, '지도 링크가 너무 깁니다.');

  return { day, time, place, region, memo, mapUrl };
}

function tripPatch(trip, raw) {
  const b = raw || {};
  const patch = {};
  if (b.name != null) {
    const name = str(b.name);
    if (!name) throw new HttpError(400, '여행 이름을 적어 주세요.');
    if (name.length > 60) throw new HttpError(400, '여행 이름은 60자 이내로 적어 주세요.');
    patch.name = name;
  }
  if (b.subtitle != null) patch.subtitle = str(b.subtitle).slice(0, 120);
  if (b.startDate != null) patch.startDate = isoDate(b.startDate, '시작');
  if (b.endDate != null) patch.endDate = isoDate(b.endDate, '종료');
  if (b.localCurrency != null) {
    const c = str(b.localCurrency).toUpperCase();
    if (!/^[A-Z]{3}$/.test(c)) throw new HttpError(400, '현지 통화는 3글자 코드로 넣어 주세요. (예: EUR)');
    patch.localCurrency = c;
  }
  if (b.exchangeRate != null) {
    const r = num(b.exchangeRate);
    if (!Number.isFinite(r) || r <= 0 || r > 1e6) throw new HttpError(400, '환율은 0보다 큰 숫자로 넣어 주세요.');
    patch.exchangeRate = Math.round(r * 1000) / 1000;
  }
  const merged = { ...trip, ...patch };
  if (merged.startDate && merged.endDate && merged.endDate < merged.startDate) {
    throw new HttpError(400, '종료일이 시작일보다 빠를 수 없습니다.');
  }
  return patch;
}

/**
 * 정산 완료 시점의 환율을 지출에 고정한다 (lockedRate).
 *   · 외화(local) 지출 중 아직 고정되지 않은 것만 — 이미 고정된 지출은 그 환율을 유지
 *   · 정산 완료 기록 때, 그리고 이미 정산 완료된 여행에서 환율이 바뀔 때(바뀌기 전 환율) 쓴다
 * @returns {number} 이번에 고정한 지출 수
 */
function lockMissingExpenseRates(trip, rate) {
  const r = Number(rate) || 0;
  if (!(r > 0)) return 0;
  let locked = 0;
  for (const e of trip.expenses || []) {
    if (!e || e.currency === 'base') continue;
    if (Number(e.lockedRate) > 0) continue;
    e.lockedRate = r;
    locked += 1;
  }
  return locked;
}

/**
 * 지출의 환율 고정을 푼다 (정산 완료를 취소했을 때).
 *   · after 가 없으면 모든 지출
 *   · after 가 있으면 그 시각(남은 가장 최근 정산 완료) 뒤에 추가된 지출만 — 이미 정산에 반영된 지출은 그대로 둔다
 * @returns {number} 고정을 푼 지출 수
 */
function releaseExpenseRates(trip, { after } = {}) {
  let released = 0;
  for (const e of trip.expenses || []) {
    if (!e || !(Number(e.lockedRate) > 0)) continue;
    if (after && e.createdAt && String(e.createdAt) <= String(after)) continue;
    delete e.lockedRate;
    released += 1;
  }
  return released;
}

function createTrip(raw, trips, now) {
  const b = raw || {};
  const name = str(b.name) || '새 여행';
  if (name.length > 60) throw new HttpError(400, '여행 이름은 60자 이내로 적어 주세요.');
  const today = new Date(now || Date.now()).toISOString().slice(0, 10);
  const startDate = isoDate(b.startDate || today, '시작');
  const endDate = isoDate(b.endDate || startDate, '종료');
  if (endDate < startDate) throw new HttpError(400, '종료일이 시작일보다 빠를 수 없습니다.');

  const localCurrency = str(b.localCurrency).toUpperCase() || 'EUR';
  if (!/^[A-Z]{3}$/.test(localCurrency)) throw new HttpError(400, '현지 통화는 3글자 코드로 넣어 주세요.');

  const rate = num(b.exchangeRate);
  const exchangeRate = Number.isFinite(rate) && rate > 0 ? Math.round(rate * 1000) / 1000 : 1500;

  // 여행마다 따로 쓰는 4자리 입장 비밀번호 — 만들 때 함께 정하면 바로 잠근다.
  // (비우면 잠그지 않고, 만든 뒤 설정에서 정할 수 있다)
  const rawPin = b.pin == null ? '' : String(b.pin).trim();
  let pinFields = { pinHash: null, pinSalt: null, pinVersion: 1 };
  if (rawPin) {
    if (!PIN_RE.test(rawPin)) throw new HttpError(400, '입장 비밀번호는 4자리 숫자로 정해 주세요.', { code: 'PIN_FORMAT' });
    const rec = makePinRecord(rawPin);
    pinFields = { pinHash: rec.pinHash, pinSalt: rec.pinSalt, pinVersion: 1 };
  }

  let participants;
  if (Array.isArray(b.participants) && b.participants.length >= 2) {
    participants = b.participants
      .slice(0, MAX_PARTICIPANTS)
      .map((p) => participantInput(p, { id: newId('ptc'), type: 'group', name: '', adults: 2, kids: 0 }));
  } else {
    participants = defaultParticipants(b.template, b.friendCount);
  }
  if (participants.length < 2) throw new HttpError(400, '참여자는 2명 이상이어야 해요.');

  const ts = new Date(now || Date.now()).toISOString();
  return {
    id: newId('trp'),
    code: uniqueCode(trips || []),
    name,
    subtitle: str(b.subtitle).slice(0, 120),
    startDate,
    endDate,
    baseCurrency: 'KRW',
    localCurrency,
    exchangeRate,
    participants,
    expenses: [],
    settlements: [],
    itinerary: [],
    ...pinFields,
    version: 1,
    createdAt: ts,
    updatedAt: ts,
  };
}

function stamp(trip) {
  trip.version = (trip.version || 0) + 1;
  trip.updatedAt = new Date().toISOString();
}

/**
 * 저장된(예전 버전) 여행 데이터를 지금 모양으로 맞춘다.
 *  · 송금 기록(settlements)이 없던 데이터는 []로 시작 — 지우지 않고 그대로 호환
 */
function normalizeTrip(trip) {
  if (!trip || typeof trip !== 'object') return trip;
  if (!Array.isArray(trip.participants)) trip.participants = [];
  if (!Array.isArray(trip.expenses)) trip.expenses = [];
  if (!Array.isArray(trip.itinerary)) trip.itinerary = [];
  if (!Array.isArray(trip.settlements)) trip.settlements = [];
  // 사진 칸이 없던 예전 일정도 그대로 열린다 (사진은 파일로만 두고 메타데이터만 남는다)
  for (const item of trip.itinerary) {
    if (!item || typeof item !== 'object') continue;
    if (!Array.isArray(item.photos)) item.photos = [];
    // 순서(order) 칸이 없던 예전 일정은 시간 순서 그대로 — 숫자로만 읽히는 값은 숫자로 맞춘다
    if (item.order != null && Number.isFinite(Number(item.order))) item.order = Number(item.order);
    else if ('order' in item) delete item.order;
  }
  // 여행별 비밀번호 — 예전 데이터에는 칸이 없다(잠기지 않은 여행)
  if (trip.pinHash && !trip.pinSalt) { trip.pinHash = null; trip.pinSalt = null; trip.pinLegacy = false; }
  if (!trip.pinHash) trip.pinHash = null;
  trip.pinVersion = pinVersionOf(trip);
  return trip;
}

const MODE_LABELS = {
  even: '똑같이 나누기',
  headcount: '전체 인원 비례',
  adults: '어른 인원 비례',
  select: '선택한 사람끼리',
  custom: '직접 금액 입력',
};

/**
 * 클라이언트로 내보낼 모양 — 비밀번호 해시·솔트는 절대 내보내지 않고 locked 여부만 알린다.
 */
function toClient(trip) {
  const settlement = settleTrip(trip);
  const { pinHash, pinSalt, pinLegacy, pinVersion, ...rest } = trip; // eslint-disable-line no-unused-vars
  return {
    ...rest,
    locked: Boolean(pinHash),
    settlement: {
      rate: settlement.rate,
      totalKrw: settlement.totalKrw,
      totalLocal: settlement.totalLocal,
      byCurrency: settlement.byCurrency,
      participants: settlement.participants,
      transfers: settlement.transfers,
      settlements: settlement.settlements,
    },
    expenses: settlement.expenses
      .slice()
      .sort((x, y) => (x.date < y.date ? 1 : x.date > y.date ? -1 : String(y.createdAt || '').localeCompare(String(x.createdAt || '')))),
    // 일차 → 그 날의 순서(order, 없으면 시간) — 손가락으로 옮긴 자리가 그대로 보인다
    itinerary: sortItinerary(trip.itinerary || []),
  };
}

function summary(trip) {
  return {
    id: trip.id,
    locked: Boolean(trip.pinHash),
    code: trip.code,
    name: trip.name,
    subtitle: trip.subtitle,
    startDate: trip.startDate,
    endDate: trip.endDate,
    localCurrency: trip.localCurrency,
    exchangeRate: trip.exchangeRate,
    participantCount: (trip.participants || []).length,
    participantNames: (trip.participants || []).map((p) => p.name),
    peopleCount: (trip.participants || []).reduce((n, p) => n + (p.type === 'person' ? 1 : (Number(p.adults) || 0) + (Number(p.kids) || 0)), 0),
    kind: (trip.participants || []).length && trip.participants.every((p) => p.type === 'person') ? 'people' : 'teams',
    expenseCount: (trip.expenses || []).length,
    itineraryCount: (trip.itinerary || []).length,
    version: trip.version,
    updatedAt: trip.updatedAt,
  };
}

function seedTrip(now) {
  const trip = createTrip(
    {
      name: '🇪🇸 스페인 마드리드 · 바르셀로나',
      subtitle: '두 가족 첫 유럽 여행',
      startDate: '2026-12-19',
      endDate: '2026-12-26',
      localCurrency: 'EUR',
      exchangeRate: 1500,
      template: 'twoFamilies',
    },
    [],
    now
  );
  const ts = new Date(now || Date.now()).toISOString();
  // 예시 지출은 넣지 않습니다 — 사용자가 첫 지출을 직접 기록해요. (깨끗한 지출 내역 0건으로 시작)
  trip.expenses = [];
  trip.itinerary = [
    {
      id: newId('itn'),
      day: 1,
      time: '14:00',
      place: '마드리드 바라하스 공항',
      region: '마드리드',
      memo: '예시 일정 — 입국 후 렌터카 픽업, 숙소 체크인 15:00',
      mapUrl: '',
      createdAt: ts,
      updatedAt: ts,
    },
    {
      id: newId('itn'),
      day: 2,
      time: '10:00',
      place: '프라도 미술관',
      region: '마드리드',
      memo: '예시 일정 — 오전 입장, 아이들은 무료',
      mapUrl: '',
      createdAt: ts,
      updatedAt: ts,
    },
  ];
  return trip;
}

module.exports = {
  CURRENCIES,
  HttpError,
  MODE_LABELS,
  MAX_PARTICIPANTS,
  newId,
  uniqueCode,
  createTrip,
  tripPatch,
  expenseInput,
  settlementInput,
  itineraryInput,
  participantInput,
  defaultParticipants,
  normalizeSplit,
  toClient,
  summary,
  seedTrip,
  stamp,
  normalizeTrip,
  sortDayItems,
  sortItinerary,
  normalizeDayOrders,
  nextOrderInDay,
  dayIsOrdered,
  lockMissingExpenseRates,
  releaseExpenseRates,
  isoDate,
  count,
};
