#!/usr/bin/env node
/**
 * Trip helper✈️ UI E2E 테스트 (Playwright, 아이폰 390×844)
 *
 *   1) 정산 탭 · 지출 추가 → 정산 금액 확인
 *   2) 인원 변경 시 재계산
 *   3) 가족 호칭 변경이 정산·지출·지출 모달에 즉시 반영
 *   4) 일정 추가 · 구글지도 링크 · 일정에서 지출 기록
 *   5) 친구 5명 새 여행 만들기 · 전환 · 5명/3명 정산(최소 송금)
 *   6) 두 기기 동시 사용(폴링 동기화)
 *   7) 콘솔 오류 0건
 *
 *   npm run test:ui
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const WORKSPACE = path.resolve(ROOT, '..');
const SHOT_DIR = process.env.SHOT_DIR ? path.resolve(process.env.SHOT_DIR) : path.join(WORKSPACE, 'downloads', 'family-trip-screens', 'steps');

const BROWSERS = path.join(WORKSPACE, '.tools', 'pw-browsers');
if (!process.env.PLAYWRIGHT_BROWSERS_PATH && fs.existsSync(BROWSERS)) process.env.PLAYWRIGHT_BROWSERS_PATH = BROWSERS;
const LIBS = path.join(WORKSPACE, '.tools', 'libs');
if (fs.existsSync(LIBS)) process.env.LD_LIBRARY_PATH = [LIBS, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':');
const { chromium } = require('playwright');

fs.mkdirSync(SHOT_DIR, { recursive: true });

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'trip-ui-'));
const DATA_DIR = path.join(tmpRoot, 'data');
let server;
let fxServer;
let browser;
let base;

const errors = [];
const steps = [];
function step(name) {
  steps.push(name);
  console.log(`\n▶ ${name}`);
}

async function waitForServer(url, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(`${url}/api/health`);
      if (r.ok) return;
    } catch { /* 대기 */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('서버가 뜨지 않았습니다.');
}

async function shot(page, name) {
  const file = path.join(SHOT_DIR, name);
  await page.screenshot({ path: file });
  console.log(`   📸 ${name}`);
  return file;
}

// ── 테스트용 PNG 만들기 ───────────────────────────────────
// 사람·장소와 무관한 단색 이미지. 사진 기능 확인에만 쓰고 실제 사진은 쓰지 않는다.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function makePng(width, height, [r, g, b]) {
  const zlib = require('node:zlib');
  const row = Buffer.alloc(width * 3 + 1);
  for (let x = 0; x < width; x++) {
    row[1 + x * 3] = r;
    row[2 + x * 3] = g;
    row[3 + x * 3] = b;
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  };
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const api = async (p, opts) => {
  const r = await fetch(base + p, opts);
  return { status: r.status, data: await r.json().catch(() => null) };
};

async function run() {
  // ── 네이버 환율 fixture (외부 네트워크 없이 동작) ─────────
  const FX_FIXTURE = { EUR: '1,471.88', USD: '1,343.20', JPY: '843.35' };
  fxServer = http.createServer((req, res) => {
    const cur = (/FX_([A-Z]{3})KRW/.exec(req.url || '') || [])[1] || 'EUR';
    res.writeHead(200, { 'Content-Type': 'application/json;charset=UTF-8' });
    res.end(JSON.stringify({
      exchangeInfo: {
        calcPrice: FX_FIXTURE[cur] || FX_FIXTURE.EUR,
        localTradedAt: '2026-11-25T10:44:33+09:00',
        marketStatus: 'OPEN',
        stockExchangeType: { nameKor: '하나은행' },
      },
    }));
  });
  await new Promise((r) => fxServer.listen(0, '127.0.0.1', r));
  const FX_BASE = `http://127.0.0.1:${fxServer.address().port}`;

  // ── 서버 ──────────────────────────────────────
  const port = 3200 + Math.floor(Math.random() * 400);
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: { ...process.env, PORT: String(port), DATA_DIR, NODE_ENV: 'test', NAVER_EXCHANGE_API_BASE: FX_BASE },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', () => {});
  server.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));
  await waitForServer(base);

  browser = await chromium.launch();
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    locale: 'ko-KR',
    timezoneId: 'Asia/Seoul',
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

  // ── 1. 첫 화면 · 정산 ─────────────────────────
  step('1. 첫 화면: 첫 번째 탭 일정 · 정산 요약');
  await page.goto(base, { waitUntil: 'networkidle' });
  await page.waitForSelector('#view .section-title');
  await page.waitForTimeout(400);
  // 처음 여는 기기: 여행 목록이 먼저 보이고, 누르면 그 여행이 열린다 (잠금 화면이 아니라 목록)
  assert.ok(await page.$('#view [data-act="open-trip"]'), '여행 목록이 먼저 보인다');
  assert.ok(!(await page.getAttribute('#lockScreen', 'class')).includes('is-open'), '전역 잠금 화면 없음');
  await page.click('#view [data-act="open-trip"]');
  await page.waitForTimeout(500);

  assert.equal(await page.title(), 'Trip helper✈️');
  assert.equal(await page.getAttribute('meta[name="apple-mobile-web-app-title"]', 'content'), 'Trip helper✈️');
  const brand = await page.textContent('.brand');
  assert.match(brand, /Trip helper/);

  // Cart helper 스타일 골격: 글로시 상단 바 + 하단 고정 탭 3개 + 새로고침
  const tabs = await page.$$eval('#tabbar .tab', (els) => els.map((e) => e.dataset.tab));
  assert.deepEqual(tabs, ['plan', 'settle', 'rate', 'settings'], '하단 탭 순서: 일정·정산·환율·설정');
  const tabLabels = await page.$$eval('#tabbar .tab-label', (els) => els.map((e) => e.textContent.trim()));
  assert.deepEqual(tabLabels, ['일정', '정산', '환율', '설정']);
  // Cart helper 처럼 이모지 아이콘 — 비활성은 흑백/흐리게, 활성은 컬러
  const tabIcons = await page.$$eval('#tabbar .tab-ico', (els) => els.map((e) => e.textContent.trim()));
  assert.deepEqual(tabIcons, ['🗓️', '🧾', '💱', '⚙️'], `이모지 탭 아이콘: ${tabIcons.join(' ')}`);
  const tabLook = await page.evaluate(() => [...document.querySelectorAll('#tabbar .tab')].map((t) => {
    const ico = getComputedStyle(t.querySelector('.tab-ico'));
    return { on: t.classList.contains('is-active'), filter: ico.filter, opacity: ico.opacity };
  }));
  assert.match(tabLook[0].filter, /none/, '활성 탭 아이콘은 컬러');
  assert.ok(tabLook.slice(1).every((t) => /grayscale/.test(t.filter) && Number(t.opacity) < 1), '비활성 탭 아이콘은 흑백·흐리게');
  assert.ok(await page.$('#btnRefresh'), '상단 새로고침 버튼');
  const barBg = await page.$eval('.appbar', (el) => getComputedStyle(el).backgroundImage);
  assert.match(barBg, /linear-gradient/, '상단 바 글로시 그라데이션');
  const fontFamily = await page.evaluate(() => getComputedStyle(document.body).fontFamily);
  assert.match(fontFamily, /NanumSquareRound/, `본문 폰트: ${fontFamily}`);
  assert.match(fontFamily, /-apple-system|Apple SD Gothic Neo/, `폰트 폴백: ${fontFamily}`);
  // 로컬 woff2 실로딩 확인 (regular·bold 둘 다)
  const fontsReady = await page.evaluate(async () => {
    await document.fonts.ready;
    return {
      regular: document.fonts.check('400 15px NanumSquareRound'),
      medium: document.fonts.check('500 15px NanumSquareRound'),
      bold: document.fonts.check('600 15px NanumSquareRound'),
      faces: [...document.fonts].filter((f) => f.family.replace(/["']/g, '') === 'NanumSquareRound')
        .map((f) => `${f.weight}:${f.status}`),
    };
  });
  assert.equal(fontsReady.regular, true, `Regular 로드: ${fontsReady.faces.join(',')}`);
  assert.equal(fontsReady.medium, true, `Medium 로드: ${fontsReady.faces.join(',')}`);
  assert.equal(fontsReady.bold, true, `Bold 로드: ${fontsReady.faces.join(',')}`);
  assert.match(fontsReady.faces.join(','), /400[^,]*:loaded/, `Regular 실제 로드됨: ${fontsReady.faces.join(',')}`);
  assert.match(fontsReady.faces.join(','), /600[^,]*:loaded/, `Bold 실제 로드됨: ${fontsReady.faces.join(',')}`);
  const fontReq = await page.evaluate(() => performance.getEntriesByType('resource')
    .filter((e) => e.name.includes('/fonts/')).map((e) => `${e.name.split('/').pop()}:${Math.round(e.transferSize / 1024)}KB`));
  console.log(`   폰트: ${fontsReady.faces.join(', ')} / ${fontReq.join(', ')}`);
  const tabbarPos = await page.$eval('#tabbar', (el) => getComputedStyle(el).position);
  assert.equal(tabbarPos, 'fixed', '하단 탭 바 고정');

  await page.waitForFunction(() => document.querySelector('#tripName').textContent.includes('스페인'));
  // 앱을 열면 맨 왼쪽 탭(일정)이 기본으로 열린다
  assert.match(await page.getAttribute('#tabbar .tab[data-tab="plan"]', 'class'), /is-active/, '첫 화면은 일정 탭');
  assert.match(await page.textContent('#btnAdd'), /일정 추가하기/);
  assert.match(await page.textContent('#view'), /Day 1/);

  // 정산 탭으로 이동해 정산 요약 확인
  await page.click('#tabbar .tab[data-tab="settle"]');
  await page.waitForSelector('.hero');
  await page.waitForTimeout(250);
  const heroText = await page.textContent('.hero');
  assert.match(heroText, /정산 상태/, '지출이 없으면 정산 상태로 보인다');
  assert.match(heroText, /딱 맞아요😆/);
  assert.match(heroText, /첫 지출을 기록해 보세요/);
  assert.match(heroText, /총 지출/);
  assert.match(heroText, /0건/, '기본 시드 지출은 0건');
  const emptyView = await page.textContent('#view');
  assert.match(emptyView, /지출 내역/);
  assert.match(emptyView, /아직 지출이 없어요/);

  // 정산 탭 카드 순서: 정산할 금액 → ＋ 지출 추가하기 → (송금 완료 내역) → 지출 내역 → 참여자별 정산(맨 아래)
  const cardOrder = await page.evaluate(() => {
    const nodes = [...document.querySelector('#view').children];
    const find = (fn) => nodes.findIndex(fn);
    return {
      hero: find((n) => n.classList.contains('hero')),
      add: find((n) => n.id === 'btnAdd'),
      expenses: find((n) => n.classList.contains('section-title') && n.textContent.includes('지출 내역')),
      people: find((n) => n.classList.contains('card') && n.textContent.includes('참여자별 정산')),
    };
  });
  assert.ok(cardOrder.hero >= 0, '정산할 금액 카드');
  assert.ok(cardOrder.add > cardOrder.hero, '지출 추가하기 버튼은 정산할 금액 아래');
  assert.ok(cardOrder.expenses > cardOrder.add, '지출 내역은 지출 추가하기 아래');
  assert.ok(cardOrder.people > cardOrder.expenses, '참여자별 정산은 지출 내역 아래(맨 끝)');
  const summaryText = await page.textContent('.trip-summary');
  assert.match(summaryText, /12\.19 – 12\.26/, '여행 요약 바 날짜');
  assert.match(summaryText, /1 EUR = 1,500원/, '여행 요약 바 환율');
  const rateBadge = await page.$('.trip-summary .summary-link');
  assert.ok(rateBadge, '요약 바 환율 배지는 누를 수 있는 버튼');

  const chips = await page.$$('#peopleStrip .person-chip:not(.is-add)');
  assert.equal(chips.length, 2, '두 가족 칩');

  // 아바타: 파스텔 틴트 사각(스퀘어클) + 은은한 테두리
  const av = await page.$eval('#peopleStrip .avatar', (el) => {
    const c = getComputedStyle(el);
    return { radius: c.borderRadius, bg: c.backgroundColor, border: c.borderColor, color: c.color };
  });
  assert.equal(av.bg, 'rgb(231, 243, 253)', `스카이 틴트 배경: ${av.bg}`);
  assert.equal(av.color, 'rgb(20, 103, 163)', `포인트 글자: ${av.color}`);
  assert.notEqual(av.radius, '50%', '동그라미가 아닌 사각 아바타');
  assert.match(av.radius, /^\d+px$/);
  assert.match(av.border, /rgb\(201, 228, 248\)/, '은은한 테두리');

  // 주요 CTA는 글로시 하늘색
  const ctaBg = await page.$eval('#btnAdd', (el) => getComputedStyle(el).backgroundImage);
  assert.match(ctaBg, /linear-gradient/);
  assert.match(await page.textContent('#btnAdd'), /지출 추가하기/);
  await shot(page, '01-settle.png');

  const tripBefore = (await api('/api/trips')).data.trips.find((t) => t.name.includes('스페인'));

  // ── 2. 지출 추가 ──────────────────────────────
  step('2. 지출 추가 → 정산 금액 반영');
  await page.click('#btnAdd');
  await page.waitForSelector('#exTitle');
  await page.fill('#exTitle', '저녁 식사');
  await page.fill('#exAmount', '120');
  await page.fill('#exDate', '2026-12-20');
  await page.click('#exPayers .chip >> nth=0'); // A가족 결제
  await page.click('.radio[data-mode="headcount"]'); // 인원 비례 — 인원 변경 재계산 확인용
  await page.waitForTimeout(200);
  await shot(page, '02-expense-form.png');
  await page.click('[data-act="save-expense"]');
  await page.waitForSelector('#sheetLayer:not(.is-open)');
  await page.waitForTimeout(500);

  const afterExpense = (await api(`/api/trips/${tripBefore.id}`)).data;
  const expectedTotal = 120 * 1500;
  assert.equal(afterExpense.settlement.totalKrw, expectedTotal, '지출 1건 = 180,000원');
  const viewText = await page.textContent('#view');
  assert.match(viewText, /저녁 식사/);
  assert.match(viewText, /180,000/, '원화 환산이 목록에 보인다');
  await shot(page, '03-settle-after-expense.png');

  // ── 2-1. 정산 완료 스위치(iOS 토글) ──
  step('2-1. 송금 정산 스위치 — iOS 토글로 정산 완료 → 확인창으로 되돌리기');
  await page.waitForSelector('.transfer .settle-toggle');
  const settleSwitch = page.locator('.transfer .settle-toggle').first();
  assert.equal(await settleSwitch.getAttribute('aria-checked'), 'false', '미정산 스위치는 OFF');
  assert.match(await settleSwitch.textContent(), /정산/);
  const switchLook = await settleSwitch.locator('.switch-ios').evaluate((el) => {
    const c = getComputedStyle(el);
    return { radius: c.borderRadius, w: el.offsetWidth, h: el.offsetHeight, knob: getComputedStyle(el, '::after').transform };
  });
  assert.match(switchLook.radius, /999/, `매끈한 알약 트랙: ${switchLook.radius}`);
  assert.ok(switchLook.w >= 40 && switchLook.h >= 24, `iOS 스위치 크기 ${switchLook.w}×${switchLook.h}`);
  assert.equal(switchLook.knob, 'none', 'OFF는 노브가 왼쪽');
  // 이름이 잘리지 않고, 토글 때문에 카드가 넘치지 않는다
  const rowFit = await page.locator('.transfer').first().evaluate((el) => {
    const name = el.querySelector('.who .name');
    return { overflow: el.scrollWidth - el.clientWidth, wrap: getComputedStyle(name).whiteSpace };
  });
  assert.ok(rowFit.overflow <= 0, `송금 줄이 카드 밖으로 넘치지 않음 (${rowFit.overflow}px)`);
  assert.notEqual(rowFit.wrap, 'nowrap', '긴 이름은 잘리지 않고 두 줄로 흐른다');
  await shot(page, '03-1-settle-toggle-off.png');

  const pendingAmount = (await api(`/api/trips/${tripBefore.id}`)).data.settlement.transfers[0].amount;
  await settleSwitch.click();
  await page.waitForTimeout(900);
  const settledTrip = (await api(`/api/trips/${tripBefore.id}`)).data;
  assert.equal(settledTrip.settlement.settlements.length, 1, '송금 기록이 서버에 남었다');
  assert.equal(settledTrip.settlement.settlements[0].amount, pendingAmount);
  assert.equal(settledTrip.settlement.transfers.length, 0, '남은 송금 0건');
  assert.equal(await page.locator('.transfer').count(), 0, '송금 안내에서 빠졌다');
  assert.match(await page.textContent('.hero'), /딱 맞아요😆/);
  assert.match(await page.textContent('.hero'), /송금까지 모두 정산 완료됐어요/, '다 정산하면 hero 안내 문구');
  assert.match(await page.textContent('#view'), /송금 완료 내역/, '아래에 송금 완료 내역 섹션');
  // 송금 완료 내역이 생겨도 순서는 정산 상태 → ＋ 지출 추가하기 → 송금 완료 내역 → 지출 내역
  const doneOrder = await page.evaluate(() => {
    const nodes = [...document.querySelector('#view').children];
    const find = (fn) => nodes.findIndex(fn);
    return {
      hero: find((n) => n.classList.contains('hero')),
      add: find((n) => n.id === 'btnAdd'),
      done: find((n) => n.classList.contains('done-card')),
      expenses: find((n) => n.classList.contains('section-title') && n.textContent.includes('지출 내역')),
    };
  });
  assert.ok(doneOrder.add > doneOrder.hero, '지출 추가하기 버튼은 정산 상태 바로 아래');
  assert.ok(doneOrder.done > doneOrder.add, '송금 완료 내역은 지출 추가하기 아래');
  assert.ok(doneOrder.expenses > doneOrder.done, '지출 내역은 송금 완료 내역 아래');
  const doneSwitch = page.locator('.done-item .settle-toggle').first();
  assert.equal(await doneSwitch.getAttribute('aria-checked'), 'true', '완료 항목 스위치는 ON');
  assert.match((await doneSwitch.textContent()).replace(/\s+/g, ' '), /정산 완료/);
  const onLook = await doneSwitch.locator('.switch-ios').evaluate((el) => ({
    bg: getComputedStyle(el).backgroundImage,
    knob: getComputedStyle(el, '::after').transform,
  }));
  assert.match(onLook.bg, /linear-gradient/, 'ON 트랙은 글로시한 하늘색/파란색');
  assert.notEqual(onLook.knob, 'none', '노브가 오른쪽으로 이동');
  await shot(page, '03-2-settle-done-toggle-on.png');

  // 완료 스위치를 끄려 하면 확인창 — 취소하면 그대로, 확인하면 위로 복원
  await doneSwitch.click();
  await page.waitForSelector('#sheetLayer.is-open');
  const confirmText = await page.textContent('#sheetBody');
  assert.match(confirmText, /정산 완료를 취소할까요/);
  assert.match(confirmText, /취소/);
  assert.match(confirmText, /확인/);
  await shot(page, '03-3-settle-undo-confirm.png');
  await page.click('#sheetBody [data-act="close-sheet"]');
  await page.waitForTimeout(600);
  assert.equal((await api(`/api/trips/${tripBefore.id}`)).data.settlement.settlements.length, 1, '취소를 누르면 기록이 그대로');
  assert.equal(await page.locator('.done-item .settle-toggle').getAttribute('aria-checked'), 'true');

  await page.locator('.done-item .settle-toggle').click();
  await page.waitForSelector('#sheetLayer.is-open');
  await page.click('#sheetBody [data-act="confirm-yes"]');
  await page.waitForTimeout(900);
  const restored = (await api(`/api/trips/${tripBefore.id}`)).data;
  assert.equal(restored.settlement.settlements.length, 0, '확인하면 기록이 지워진다');
  assert.equal(restored.settlement.transfers.length, 1, '송금 안내로 다시 돌아온다');
  assert.equal(restored.settlement.transfers[0].amount, pendingAmount);
  assert.equal(await page.locator('.done-item').count(), 0, '완료 내역 섹션도 사라진다');
  assert.match(await page.textContent('.hero'), /한 번만 보내면 정산 끝|번 송금하면 딱 맞아요/);
  assert.equal(await page.locator('.transfer .settle-toggle').first().getAttribute('aria-checked'), 'false', '돌아온 스위치는 OFF');
  await shot(page, '03-4-settle-restored.png');

  // ── 2-2. 정산 완료 뒤 환율 변경 → 정산 금액 유지 ────────
  step('2-2. 정산 완료 뒤 환율을 바꿔도 정산 금액·딱 맞아요가 그대로');
  await page.locator('.transfer .settle-toggle').first().click();
  await page.waitForTimeout(900);
  const lockedNow = (await api(`/api/trips/${tripBefore.id}`)).data;
  assert.deepEqual(lockedNow.settlement.transfers, []);
  assert.equal(lockedNow.expenses[0].lockedRate, 1500, '정산 완료 시점 환율이 지출에 고정');

  // 다른 기기(API)에서 환율을 1,600원으로 바꿈 → 이미 정산한 금액은 그대로여야 한다
  const patchedRate = await fetch(`${base}/api/trips/${tripBefore.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ exchangeRate: 1600 }),
  }).then((r) => r.json());
  assert.equal(patchedRate.settlement.totalKrw, expectedTotal, '환율을 바꿔도 총 지출 그대로');
  await page.click('#btnRefresh');
  await page.waitForTimeout(900);
  assert.match(await page.textContent('.hero'), /딱 맞아요😆/);
  assert.doesNotMatch(await page.textContent('.hero'), /한 번만 보내면 정산 끝/, '송금 안내가 다시 생기지 않는다');
  assert.match(await page.textContent('#view'), /180,000/, '지출 금액도 1,500원 기준 그대로');
  assert.match(await page.textContent('.summary-link'), /1,600원/, '여행 환율은 새 값으로 표시');
  await shot(page, '03-5-settle-after-rate-change.png');

  // 되돌리기 — 정산 완료 취소 + 환율 1,500원 (이후 단계는 1,500원 기준)
  await fetch(`${base}/api/trips/${tripBefore.id}/settlements/${lockedNow.settlement.settlements[0].id}`, { method: 'DELETE' });
  await fetch(`${base}/api/trips/${tripBefore.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ exchangeRate: 1500 }),
  });
  await page.click('#btnRefresh');
  await page.waitForTimeout(900);
  const backTo1500 = (await api(`/api/trips/${tripBefore.id}`)).data;
  assert.equal(backTo1500.settlement.totalKrw, expectedTotal);
  assert.equal(backTo1500.settlement.transfers.length, 1, '취소하면 송금 안내로 돌아온다');
  assert.equal(backTo1500.expenses[0].lockedRate, undefined, '환율 고정도 풀린다');

  // ── 3. 인원 변경 재계산 ───────────────────────
  step('3. 인원 변경 → 인원 비례 부담 재계산');
  const beforeA = afterExpense.settlement.participants[0].burden;
  await page.click('#tabbar .tab[data-tab="settings"]');
  await page.waitForSelector('#stName');
  await page.waitForTimeout(400);
  await shot(page, '04-settings.png');

  // 설정 탭 하나에 여행 정보·참여자·공유 링크·자동 동기화·여행 관리가 모두 모여 있다
  const settingsText = await page.textContent('#view');
  assert.match(settingsText, /여행 정보/);
  assert.match(settingsText, /함께 쓰는 링크/);
  assert.match(settingsText, /자동 동기화/);
  assert.match(settingsText, /새 여행 만들기/);
  assert.match(settingsText, /여행 삭제/);
  assert.ok(await page.$('#syncBadge'), '동기화 상태 표시');
  const shareUrl = await page.textContent('#view .share-box .url');
  assert.match(shareUrl, /\/t\/[A-Z0-9]{6}$/, `공유 링크 /t/CODE: ${shareUrl}`);

  // 설정 여행 정보 카드에서도 네이버 환율을 채울 수 있다 (저장은 '여행 정보 저장'으로 확정)
  await page.click('#view [data-act="st-rate-fetch"]');
  await page.waitForTimeout(700);
  assert.equal(await page.inputValue('#stRate'), '1,471.88', '네이버 환율이 입력 칸에 채워짐');
  assert.match(await page.textContent('#toast'), /저장을 누르면 반영돼요/);
  await page.fill('#stRate', '1500'); // 이후 단계는 1,500원 기준으로 계속

  // 설정 탭에서 여행 정보 저장 → 서버에 남고 상단 pill에도 반영
  await page.fill('#stSub', '두 가족 첫 유럽 여행 · 겨울');
  await page.click('#view [data-act="save-settings"]');
  await page.waitForTimeout(800);
  const savedTrip = (await api(`/api/trips/${tripBefore.id}`)).data;
  assert.equal(savedTrip.subtitle, '두 가족 첫 유럽 여행 · 겨울', '설정 탭 저장이 서버에 반영');

  // 상단 새로고침 버튼으로 최신 상태 다시 불러오기
  await page.click('#btnRefresh');
  await page.waitForTimeout(900);
  assert.match(await page.textContent('#toast'), /불러왔어요/);

  // A가족 이름 칩 → 참여자 시트에서 아이 수 2 → 0
  await page.click('#view [data-act="edit-participant"] >> nth=0');
  await page.waitForSelector('#ptAdults');
  await page.click('[data-act="pt-k-minus"]');
  await page.click('[data-act="pt-k-minus"]');
  await page.waitForTimeout(200);
  await shot(page, '05-participant.png');
  await page.click('[data-act="save-participant"]');
  await page.waitForSelector('#sheetLayer:not(.is-open)');
  await page.waitForTimeout(700);

  const afterCount = (await api(`/api/trips/${tripBefore.id}`)).data;
  const aAfter = afterCount.settlement.participants.find((p) => p.id === afterExpense.settlement.participants[0].id);
  assert.equal(afterCount.participants[0].kids, 0);
  assert.notEqual(aAfter.burden, beforeA, '인원 변경 후 부담액이 달라진다');
  assert.equal(afterCount.settlement.participants.reduce((s, p) => s + p.burden, 0), expectedTotal);
  assert.match(await page.textContent('#view'), /참여자/);

  // 정산 탭으로 돌아가 재계산 확인
  await page.click('#tabbar .tab[data-tab="settle"]');
  await page.waitForTimeout(400);
  const burdenText = await page.textContent('#view');
  assert.match(burdenText, /어른2·아이0/);

  // ── 4. 호칭 변경 반영 ────────────────────────
  step('4. 가족 호칭 변경 → 정산·지출·모달에 즉시 반영');
  await page.click('#peopleStrip .person-chip >> nth=0');
  await page.waitForSelector('#ptName');
  await page.fill('#ptName', '김家');
  await page.click('[data-act="save-participant"]');
  await page.waitForTimeout(700);

  assert.match(await page.textContent('#peopleStrip'), /김家/);
  const settleText = await page.textContent('#view');
  assert.match(settleText, /김家/, '정산 히어로/목록에 새 호칭');
  assert.match(settleText, /김家 결제/, '지출 목록 결제자 이름');
  await shot(page, '06-renamed.png');

  await page.click('#btnAdd');
  await page.waitForSelector('#exPayers');
  const payerChips = await page.$$eval('#exPayers .chip', (els) => els.map((e) => e.textContent.trim()));
  assert.ok(payerChips.some((c) => c.includes('김家')), `지출 모달 결제자 칩에 새 호칭: ${payerChips.join(',')}`);
  assert.ok(payerChips.some((c) => c.includes('B가족')), '다른 가족 이름도 유지');
  await shot(page, '07-expense-modal-honorific.png');
  await page.click('.sheet-close');
  await page.waitForTimeout(300);

  // ── 5. 일정 ──────────────────────────────────
  step('5. 일정 추가 · 구글지도 링크 · 일정에서 지출 기록');
  await page.click('#tabbar .tab[data-tab="plan"]');
  await page.waitForTimeout(400);
  assert.match(await page.textContent('#btnAdd'), /일정 추가하기/);
  await page.click('#btnAdd');
  await page.waitForSelector('#itPlace');
  await page.selectOption('#itDay', '2');
  await page.fill('#itTime', '10:00');
  await page.fill('#itPlace', '사그라다 파밀리아');
  await page.fill('#itRegion', '바르셀로나');
  await page.fill('#itMemo', '예약 10:00 · 아이들은 무료');
  await page.waitForTimeout(200);
  await shot(page, '08-itinerary-form.png');
  await page.click('[data-act="save-itinerary"]');
  await page.waitForTimeout(700);

  const planText = await page.textContent('#view');
  assert.match(planText, /사그라다 파밀리아/);
  assert.match(planText, /Day 2/);
  const mapLinks = await page.$$eval('.itn a.mini-btn', (els) => els.map((e) => ({ href: e.getAttribute('href'), target: e.getAttribute('target'), text: e.textContent })));
  const mapHref = mapLinks[mapLinks.length - 1].href;
  assert.ok(mapHref.startsWith('https://www.google.com/maps/search/?api=1&query='), `지도 링크: ${mapHref}`);
  assert.ok(decodeURIComponent(mapHref).includes('사그라다 파밀리아'), `지도 링크에 장소명: ${decodeURIComponent(mapHref)}`);

  // 지도 링크가 새 창으로
  assert.equal(mapLinks[mapLinks.length - 1].target, '_blank');

  // 일정 → 지출 기록 (항목명·날짜 자동 채움)
  const cards = await page.$$('.itn');
  await (await cards[cards.length - 1].$('[data-act="itn-to-expense"]')).click();
  await page.waitForSelector('#exTitle');
  assert.equal(await page.inputValue('#exTitle'), '사그라다 파밀리아');
  assert.equal(await page.inputValue('#exDate'), '2026-12-20');
  await page.fill('#exAmount', '38');
  await page.click('[data-act="save-expense"]');
  await page.waitForTimeout(700);
  await shot(page, '09-plan.png');
  const withItnExpense = (await api(`/api/trips/${tripBefore.id}`)).data;
  assert.ok(withItnExpense.expenses.some((e) => e.title === '사그라다 파밀리아' && e.date === '2026-12-20'));

  // ── 5-1. 환율 탭 ─────────────────────────────
  step('5-1. 환율 탭 — 네이버 환율 · 현지↔원화 양방향 계산');
  await page.click('#tabbar .tab[data-tab="rate"]');
  await page.waitForSelector('#cvLocal');
  await page.waitForTimeout(400);
  const rateView = await page.textContent('#view');
  assert.match(rateView, /환율 계산기/);
  assert.match(rateView, /1 EUR = 1,500원/, '여행에 저장된 환율이 적용 중');
  assert.match(rateView, /네이버 환율 불러오기/);
  assert.match(rateView, /€5.*€10.*€20.*€50.*€100/s, '빠른 금액 칩');
  await shot(page, '09b-rate-calculator.png');

  // 현지 통화 → 원화
  await page.fill('#cvLocal', '25');
  await page.waitForTimeout(150);
  assert.equal(await page.inputValue('#cvKrw'), '37,500', '25 EUR → 37,500원');

  // 원화 → 현지 통화 (반대 방향도 즉시 계산)
  await page.fill('#cvKrw', '90000');
  await page.waitForTimeout(150);
  assert.equal(await page.inputValue('#cvLocal'), '60', '90,000원 → 60 EUR');

  // 빠른 금액 칩 €50
  await page.click('#cvChips [data-act="rate-chip"] >> nth=3');
  await page.waitForTimeout(150);
  assert.equal(await page.inputValue('#cvLocal'), '50');
  assert.equal(await page.inputValue('#cvKrw'), '75,000', '€50 칩 → 75,000원');

  // 초기화
  await page.click('#view [data-act="rate-clear"]');
  await page.waitForTimeout(150);
  assert.equal(await page.inputValue('#cvLocal'), '');
  assert.equal(await page.inputValue('#cvKrw'), '');

  // 네이버 환율 불러오기 (fixture) → 계산기에 바로 적용
  await page.click('#btnRateFetch');
  await page.waitForSelector('#rateNaver');
  await page.waitForTimeout(400);
  assert.match(await page.textContent('#rateNaver'), /1 EUR = 1,471\.88원/);
  assert.match(await page.textContent('#toast'), /네이버 환율 1,471\.88원/);
  assert.match(await page.textContent('#cvNote'), /1,471\.88원 기준/, '계산기가 네이버 환율을 쓴다');
  assert.match(await page.textContent('#fxRateValue'), /1,500원/, '저장된 환율은 아직 1,500원');
  await page.fill('#cvLocal', '10');
  await page.waitForTimeout(150);
  assert.equal(await page.inputValue('#cvKrw'), '14,719', '네이버 환율로 계산 (10 EUR → 14,719원)');
  await shot(page, '09c-rate-naver.png');

  // 이 환율 저장 → 여행 환율로 반영
  await page.click('#view [data-act="rate-save"]');
  await page.waitForTimeout(900);
  const savedFx = (await api(`/api/trips/${tripBefore.id}`)).data;
  assert.equal(savedFx.exchangeRate, 1471.88, '여행 환율이 네이버 환율로 저장됨');
  assert.match(await page.textContent('#fxRateValue'), /1,471\.88원/);
  assert.ok(!(await page.$('#rateNaver')), '저장 뒤에는 네이버 안내 상자가 사라진다');

  // 정산 요약 배지에서도 바뀐 환율 + 배지를 누르면 환율 탭으로
  await page.click('#tabbar .tab[data-tab="settle"]');
  await page.waitForTimeout(300);
  assert.match(await page.textContent('.summary-link'), /1 EUR = 1,471\.88원/);
  await page.click('.summary-link');
  await page.waitForSelector('#cvLocal');
  await page.waitForTimeout(250);
  assert.match(await page.getAttribute('#tabbar .tab[data-tab="rate"]', 'class'), /is-active/, '배지를 누르면 환율 탭');

  // ── 5-2. 여행 중 — 지난 일정 접기 · 오늘 일정 맨 위 ────────
  step('5-2. 여행 중 — 지난 Day 1 숨김 · 오늘 Day 2 맨 위 · 토글로 다시 보기');
  // 기기(브라우저 컨텍스트) 시간대는 Asia/Seoul — 오늘이 여행 2일차인 여행을 만든다
  const kstDate = (offset) => new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(Date.now() + offset * 86400000));
  const liveTrip = await fetch(`${base}/api/trips`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: '🇪🇸 여행 중 테스트', startDate: kstDate(-1), endDate: kstDate(2),
      localCurrency: 'EUR', exchangeRate: 1500, template: 'twoFamilies',
    }),
  }).then((r) => r.json());
  assert.ok(liveTrip.id, '여행 중 테스트 여행 생성');
  for (const [day, place] of [[1, '어제 다녀온 곳'], [2, '오늘 갈 곳'], [3, '내일 갈 곳']]) {
    const r = await fetch(`${base}/api/trips/${liveTrip.id}/itinerary`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ day, time: '10:00', place }),
    });
    assert.equal(r.status, 201, `Day ${day} 일정 생성`);
  }

  await page.goto(`${base}/t/${liveTrip.code}`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.querySelector('#tripName').textContent.includes('여행 중 테스트'));
  await page.waitForSelector('#view .day-block');
  await page.waitForTimeout(400);

  // 지난 Day 1 은 기본으로 숨고, 오늘(Day 2)이 ＋ 일정 추가하기 바로 아래 맨 위
  const visibleDays = await page.$$eval('#view .day-banner', (els) => els.map((e) => e.textContent.replace(/\s+/g, ' ').trim()));
  assert.equal(visibleDays.length, 2, `보이는 날짜 블록: ${visibleDays.join(' / ')}`);
  assert.match(visibleDays[0], /^Day 2/, `오늘(Day 2)이 맨 위: ${visibleDays[0]}`);
  assert.match(visibleDays[0], /오늘/, '오늘 배지');
  assert.match(visibleDays[1], /^Day 3/, `다음 날: ${visibleDays[1]}`);
  assert.doesNotMatch(visibleDays[1], /오늘/);
  const viewNow = await page.textContent('#view');
  assert.doesNotMatch(viewNow, /어제 다녀온 곳/, '지난 일정은 기본으로 숨김');
  assert.match(viewNow, /오늘 갈 곳/);
  assert.match(viewNow, /내일 갈 곳/);
  const todayBadges = await page.$$eval('#view .day-today', (els) => els.length);
  assert.equal(todayBadges, 1, '오늘 배지는 하나');

  // ＋ 일정 추가하기 → 오늘 일정 → 내일 일정 → 맨 아래 1줄 토글 순서
  const planOrder = await page.evaluate(() => {
    const nodes = [...document.querySelector('#view').children];
    return {
      add: nodes.findIndex((n) => n.id === 'btnAdd'),
      firstDay: nodes.findIndex((n) => n.classList.contains('day-block')),
      toggle: nodes.findIndex((n) => n.classList.contains('past-toggle')),
      lastDay: nodes.map((n) => n.classList.contains('day-block')).lastIndexOf(true),
    };
  });
  assert.equal(planOrder.firstDay, planOrder.add + 1, '오늘 일정이 추가 버튼 바로 아래');
  assert.equal(planOrder.toggle, planOrder.lastDay + 1, '토글은 일정 블록 맨 아래');
  const toggle = page.locator('#view .past-toggle');
  assert.match(await toggle.textContent(), /지난 일정 1일 \(1개\)/, '지난 일정 줄 수·개수');
  assert.match(await toggle.textContent(), /보기 ▾/);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  await shot(page, '09d-plan-today.png');

  // 토글 → 지난 Day 1 이 날짜 순서대로 나타난다
  await toggle.click();
  await page.waitForTimeout(350);
  const openedDays = await page.$$eval('#view .day-banner', (els) => els.map((e) => e.textContent.replace(/\s+/g, ' ').trim()));
  assert.equal(openedDays.length, 3, `펼친 뒤 3일: ${openedDays.join(' / ')}`);
  assert.match(openedDays[0], /^Day 1/, '펼치면 Day 1 부터 날짜 순서');
  assert.match(openedDays[1], /^Day 2/);
  assert.match(await page.textContent('#view'), /어제 다녀온 곳/, '지난 일정이 다시 보인다');
  const toggleOpen = page.locator('#view .past-toggle');
  assert.match(await toggleOpen.textContent(), /접기 ▴/);
  assert.equal(await toggleOpen.getAttribute('aria-expanded'), 'true');
  await shot(page, '09e-plan-past-open.png');

  // 다시 접으면 오늘 일정만
  await toggleOpen.click();
  await page.waitForTimeout(350);
  assert.equal(await page.$$eval('#view .day-block', (els) => els.length), 2, '다시 접힘');
  assert.doesNotMatch(await page.textContent('#view'), /어제 다녀온 곳/);

  // 테스트 여행은 지워서 이후 단계(여행 개수·전환)에 영향이 없게 한다
  assert.equal((await fetch(`${base}/api/trips/${liveTrip.id}`, { method: 'DELETE' })).status, 200, '테스트 여행 삭제');

  // 여행 시작 전(스페인: 12.19~)은 기존과 동일하게 Day 1 부터 전부 보인다
  await page.goto(`${base}/t/${tripBefore.code}`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.querySelector('#tripName').textContent.includes('스페인'));
  await page.waitForSelector('#view .day-block');
  await page.waitForTimeout(400);
  assert.match((await page.$$eval('#view .day-banner', (els) => els.map((e) => e.textContent.replace(/\s+/g, ' ').trim())))[0], /^Day 1/, '여행 전에는 Day 1 부터');
  assert.equal(await page.$$eval('#view .past-toggle', (els) => els.length), 0, '여행 전에는 지난 일정 토글 없음');
  assert.equal(await page.$$eval('#view .day-today', (els) => els.length), 0, '여행 전에는 오늘 배지 없음');
  assert.match(await page.textContent('#view'), /마드리드 바라하스 공항/, '지난 일정도 그대로 표시(시작 전)');

  // ── 5-3. 설정 탭 — 일정 한 번에 붙여넣기 ─────────────────────
  step('5-3. 설정 탭 — 일정 붙여넣기 → 미리보기 → 체크 해제 → 반영 → 일정 탭 확인');
  const itnBefore = (await api(`/api/trips/${tripBefore.id}`)).data.itinerary.length;
  await page.click('#tabbar .tab[data-tab="settings"]');
  await page.waitForSelector('#bulkText');
  assert.match(await page.textContent('#view'), /일정 한 번에 붙여넣기/);
  assert.match(await page.getAttribute('#bulkText', 'placeholder'), /5\/2\(일\)/, '예시 형식이 placeholder 로');
  assert.match(await page.textContent('.bulk-preview-btn'), /일정 미리보기/);
  await page.locator('#bulkText').scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
  await shot(page, '20b-settings-bulk-empty.png');

  const PASTE = [
    'ㅁ 12/20(일) 마드리드 -> 바르셀로나 이동',
    '  09:00 호텔 조식',
    '  10:00~12:00 구엘 공원 관광',
    '    - 사전 예약 필요',
    '  19:00 저녁식사 @La Boqueria (예약)',
    'ㅁ 12/21(월) 몬세라트',
    '  08:30 렌트카 수령',
    '  10:30 몬세라트 수도원 도착',
  ].join('\n');
  await page.fill('#bulkText', PASTE);
  await page.click('[data-act="bulk-preview"]');
  await page.waitForSelector('#bulkPreview .bulk-item');
  await page.waitForTimeout(300);

  const summary = (await page.textContent('.bulk-summary')).replace(/\s+/g, ' ').trim();
  assert.match(summary, /총 7개 일정/, `미리보기 요약: ${summary}`);
  assert.match(summary, /Day 2~3/, `일차 범위: ${summary}`);
  assert.match(summary, /7개 선택/);
  const bulkRows = await page.$$eval('#bulkPreview .bulk-item', (els) => els.map((e) => {
    const day = e.querySelector('.bulk-day');
    const time = e.querySelector('.bulk-time');
    const place = e.querySelector('.bulk-place');
    return {
      day: day ? day.textContent.trim() : '',
      time: time ? time.textContent.trim() : '',
      place: place ? place.textContent.trim() : '',
      checked: e.querySelector('.bulk-check').checked,
    };
  }));
  assert.equal(bulkRows.length, 7, `미리보기 줄 수: ${bulkRows.length}`);
  assert.deepEqual(bulkRows[1], { day: 'Day 2', time: '09:00', place: '호텔 조식', checked: true });
  assert.deepEqual(bulkRows[2], { day: 'Day 2', time: '10:00', place: '구엘 공원 관광', checked: true });
  assert.deepEqual(bulkRows[5], { day: 'Day 3', time: '08:30', place: '렌트카 수령', checked: true });
  assert.match(await page.textContent('#bulkPreview'), /사전 예약 필요/, '하위 불릿은 메모로');
  assert.match(await page.textContent('#bulkPreview'), /바르셀로나로 이동|마드리드 → 바르셀로나/, '이동 표기 보존');
  await shot(page, '20c-settings-bulk-preview.png');

  // 체크를 풀면 반영에서 빠진다
  await page.locator('#bulkPreview .bulk-check').first().uncheck();
  await page.waitForTimeout(150);
  assert.match(await page.textContent('#bulkPickCount'), /6개 선택/);
  assert.match(await page.getAttribute('#bulkPreview .bulk-item', 'class'), /is-off/);

  // 기존 일정 뒤에 추가 (기본) → 일정 탭으로 이동
  assert.match(await page.textContent('[data-act="bulk-mode"][data-mode="append"]'), /기존 일정 뒤에 추가/);
  assert.match(await page.textContent('[data-act="bulk-mode"][data-mode="replace"]'), /기존 일정 지우고 새로 채우기/);
  await page.click('[data-act="bulk-apply"]');
  await page.waitForFunction(() => document.querySelector('#tabbar .tab[data-tab="plan"]').classList.contains('is-active'), null, { timeout: 12000 });
  await page.waitForTimeout(700);
  assert.match(await page.textContent('#toast'), /일정 6개를 등록했어요/, '완료 토스트');
  const planAfterBulk = await page.textContent('#view');
  assert.match(planAfterBulk, /구엘 공원 관광/);
  assert.match(planAfterBulk, /La Boqueria/);
  assert.match(planAfterBulk, /몬세라트 수도원 도착/);
  assert.match(planAfterBulk, /Day 3/);
  assert.doesNotMatch(planAfterBulk, /마드리드 → 바르셀로나 이동/, '체크 해제한 줄은 등록되지 않는다');
  await shot(page, '20d-plan-after-bulk.png');

  const itnAfter = (await api(`/api/trips/${tripBefore.id}`)).data;
  assert.equal(itnAfter.itinerary.length, itnBefore + 6, '선택한 6개만 등록');
  const guell = itnAfter.itinerary.find((i) => i.place === '구엘 공원 관광');
  assert.equal(guell.day, 2);
  assert.equal(guell.time, '10:00');
  assert.match(guell.memo, /사전 예약 필요/);
  const boqueria = itnAfter.itinerary.find((i) => i.place === 'La Boqueria');
  assert.equal(boqueria.time, '19:00');
  assert.match(boqueria.memo, /저녁식사/);
  assert.ok(!itnAfter.itinerary.some((i) => i.place.includes('바르셀로나 이동')), '해제한 일차 제목은 저장 안 됨');

  // 설정 탭으로 돌아가면 초안이 비어 있다 (반영 후 초기화)
  await page.click('#tabbar .tab[data-tab="settings"]');
  await page.waitForSelector('#bulkText');
  assert.equal(await page.inputValue('#bulkText'), '');
  assert.ok(!(await page.$('#bulkPreview .bulk-item')), '반영 뒤 미리보기는 비워진다');

  // '기존 일정 지우고 새로 채우기'는 되돌릴 수 없어 확인 시트를 한 번 거친다
  await page.fill('#bulkText', 'Day 1 10:00 실수로 지우기');
  await page.click('[data-act="bulk-preview"]');
  await page.waitForSelector('#bulkPreview .bulk-item');
  await page.click('[data-act="bulk-mode"][data-mode="replace"]');
  await page.waitForTimeout(150);
  await page.click('[data-act="bulk-apply"]');
  await page.waitForSelector('#sheetBody [data-act="confirm-yes"]');
  assert.match(await page.textContent('#sheetTitle'), /기존 일정을 지울까요/);
  assert.match(await page.textContent('#sheetBody'), /지우고/);
  await shot(page, '20e-bulk-replace-confirm.png');
  await page.click('#sheetBody [data-act="close-sheet"]');
  await page.waitForTimeout(400);
  assert.equal((await api(`/api/trips/${tripBefore.id}`)).data.itinerary.length, itnBefore + 6, '확인을 취소하면 그대로');
  await page.click('[data-act="bulk-mode"][data-mode="append"]');

  await page.click('#tabbar .tab[data-tab="plan"]');
  await page.waitForTimeout(300);

  // ── 5-4. 일정 사진 — 📎 클립 표시 · 올리기 · 전체 화면 ──────
  step('5-4. 일정 사진 — 📷 표시 · 올리기 · 전체 화면으로 보기');
  const photoTrip = (await api(`/api/trips/${tripBefore.id}`)).data;
  const photoItem = photoTrip.itinerary.find((i) => i.place === '사그라다 파밀리아');
  assert.ok(photoItem, '사진을 붙일 일정이 있다');
  const photoCard = page.locator('.itn', { hasText: '사그라다 파밀리아' }).first();

  await photoCard.locator('[data-act="edit-itinerary"]').click();
  await page.waitForSelector('#itPhotoInput', { state: 'attached' });
  assert.match(await page.textContent('#itPhotoAdd'), /0\/5/);
  // 큰 PNG 두 장을 고르면 브라우저가 긴 변 1600px JPEG 로 줄여 올린다
  await page.setInputFiles('#itPhotoInput', [
    { name: 'voucher-a.png', mimeType: 'image/png', buffer: makePng(2400, 1600, [120, 180, 235]) },
    { name: 'voucher-b.png', mimeType: 'image/png', buffer: makePng(900, 1200, [246, 205, 140]) },
  ]);
  await page.waitForFunction(() => document.querySelectorAll('#itPhotoGrid .photo-tile').length === 2, null, { timeout: 20000 });
  assert.match(await page.textContent('#itPhotoAdd'), /2\/5/, '2장 담김');
  await shot(page, 'photo-01-picker.png');
  await page.click('[data-act="save-itinerary"]');
  await page.waitForFunction(() => !document.querySelector('#sheetLayer').classList.contains('is-open'), null, { timeout: 30000 });
  await page.waitForTimeout(600);

  const withPhotos = (await api(`/api/trips/${tripBefore.id}`)).data;
  const savedItem = withPhotos.itinerary.find((i) => i.id === photoItem.id);
  assert.equal(savedItem.photos.length, 2, '사진 2장이 서버에 저장');
  assert.equal(savedItem.photos[0].w, 1600, '긴 변 1600px로 줄여 올린다');
  assert.equal(savedItem.photos[0].h, 1067);
  assert.ok(savedItem.photos.every((p) => p.bytes > 0 && p.bytes < 1024 * 1024), `사진 용량: ${savedItem.photos.map((p) => p.bytes).join(', ')}`);

  // 카드에는 알약 상자 없이 📷 이모지 + 장수만 — 탭 아이콘과 같은 시스템 이모지
  const photoEmoji = photoCard.locator('.itn-photo-emoji');
  assert.equal(await photoEmoji.count(), 1, '📷 이모지');
  assert.equal((await photoEmoji.textContent()).trim(), '📷');
  assert.equal(await photoCard.locator('.itn-photo-n').textContent(), '2');
  assert.equal(await photoCard.locator('.itn-photo-pill').count(), 0, '알약 모양 배경 상자는 쓰지 않는다');
  const emojiLook = await photoEmoji.evaluate((el) => {
    const s = getComputedStyle(el);
    return { font: s.fontFamily, size: s.fontSize, bg: s.backgroundColor, border: s.borderStyle };
  });
  assert.match(emojiLook.font, /Apple Color Emoji/, `이모지 폰트: ${emojiLook.font}`);
  assert.equal(emojiLook.size, '24px');
  assert.equal(emojiLook.bg, 'rgba(0, 0, 0, 0)', '배경 상자 없음');
  assert.equal(emojiLook.border, 'none');
  await page.waitForFunction(() => [...document.querySelectorAll('.itn-photos img[data-photo]')].filter((i) => i.complete && i.naturalWidth > 0).length >= 2, null, { timeout: 20000 });
  // 저장 토스트가 사라진 뒤 찍어야 카드·사진 화면이 깨끗하게 나온다
  await page.waitForFunction(() => !document.querySelector('#toast').classList.contains('is-on'), null, { timeout: 6000 });
  await photoCard.scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  await shot(page, 'photo-02-card.png');
  await photoCard.screenshot({ path: path.join(SHOT_DIR, 'photo-02b-card-closeup.png') });
  console.log('   📸 photo-02b-card-closeup.png');

  // 사진을 누르면 전체 화면 — 📷 배지는 첫 장부터, 썸네일은 누른 그 사진부터
  const shownSize = () => page.evaluate(() => {
    const i = document.querySelector('#pvImg');
    return { w: i ? i.naturalWidth : 0, h: i ? i.naturalHeight : 0 };
  });
  const openFromCard = async (locator) => {
    await locator.click();
    await page.waitForSelector('#photoViewer:not([hidden])');
    await page.waitForFunction(() => { const i = document.querySelector('#pvImg'); return i && i.complete && i.naturalWidth > 0; }, null, { timeout: 20000 });
  };
  const thumbBtns = photoCard.locator('.itn-photo-thumbs .itn-thumb');
  assert.equal(await thumbBtns.count(), 2, '카드에 사진 2장의 썸네일이 각각 하나씩');
  assert.equal(await thumbBtns.nth(1).getAttribute('data-idx'), '1', '2번째 썸네일은 자기 순서를 갖고 있다');

  await openFromCard(photoCard.locator('.itn-photo-btn'));
  assert.equal(await page.textContent('#pvCount'), '1 / 2');
  await shot(page, 'photo-03-viewer.png');
  await page.click('[data-act="photo-next"]');
  await page.waitForTimeout(500);
  assert.equal(await page.textContent('#pvCount'), '2 / 2');
  await page.waitForFunction(() => { const i = document.querySelector('#pvImg'); return i && i.complete && i.naturalWidth > 0; });
  await shot(page, 'photo-04-viewer-next.png');
  await page.click('[data-act="close-photos"]');
  await page.waitForFunction(() => document.querySelector('#photoViewer').hidden);

  // 2번째 썸네일을 누르면 첫 장이 아니라 그 사진(2/2)으로 바로 열린다
  await openFromCard(thumbBtns.nth(1));
  assert.equal(await page.textContent('#pvCount'), '2 / 2', '2번째 썸네일은 2번째 사진으로 열린다');
  assert.deepEqual(await shownSize(), { w: savedItem.photos[1].w, h: savedItem.photos[1].h }, '전체 화면에 2번째 사진이 뜬다');
  await shot(page, 'photo-04b-viewer-second-thumb.png');
  await page.click('[data-act="close-photos"]');
  await page.waitForFunction(() => document.querySelector('#photoViewer').hidden);

  // 1번째 썸네일은 1/2
  await openFromCard(thumbBtns.nth(0));
  assert.equal(await page.textContent('#pvCount'), '1 / 2', '1번째 썸네일은 1번째 사진으로');
  assert.deepEqual(await shownSize(), { w: savedItem.photos[0].w, h: savedItem.photos[0].h }, '전체 화면에 1번째 사진이 뜬다');

  // 전체 화면 아래 사진 목록에서도 고른 사진으로 바뀐다
  await page.click('#pvThumbs [data-act="photo-goto"][data-id="1"]');
  await page.waitForFunction(() => document.querySelector('#pvCount').textContent === '2 / 2', null, { timeout: 10000 });
  await page.waitForFunction(() => { const i = document.querySelector('#pvImg'); return i && i.complete && i.naturalWidth > 0; }, null, { timeout: 20000 });
  assert.deepEqual(await shownSize(), { w: savedItem.photos[1].w, h: savedItem.photos[1].h }, '아래 목록에서 고른 사진이 뜬다');
  await page.click('[data-act="close-photos"]');
  await page.waitForFunction(() => document.querySelector('#photoViewer').hidden);

  // ── 5-4b. 사진 전체 화면 — 좌우로 밀어 넘기기 ──────────────
  step('5-4b. 사진 전체 화면 — 좌우로 밀어 넘기기(스와이프)');
  // 아이폰처럼 진짜 터치 이벤트를 보낸다 (마우스 드래그가 아니라 CDP 터치)
  const cdp = await page.context().newCDPSession(page);
  const swipeStage = async (dx, dy = 0, { steps = 12, gap = 10 } = {}) => {
    const box = await page.locator('#pvStage').boundingBox();
    const x0 = Math.round(box.x + box.width / 2 - dx / 2);
    const y0 = Math.round(box.y + box.height / 2 - dy / 2);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x0, y: y0, id: 1 }] });
    for (let i = 1; i <= steps; i++) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: Math.round(x0 + (dx * i) / steps), y: Math.round(y0 + (dy * i) / steps), id: 1 }],
      });
      await page.waitForTimeout(gap);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  const pvCount = () => page.textContent('#pvCount');
  const pvShift = () => page.evaluate(() => {
    const m = getComputedStyle(document.querySelector('#pvImg')).transform.match(/matrix\(([^)]+)\)/);
    return m ? Math.round(Number(m[1].split(',')[4])) : 0;
  });

  await openFromCard(photoCard.locator('.itn-photo-btn'));
  assert.equal(await pvCount(), '1 / 2');

  // 왼쪽으로 밀면 다음 사진
  await swipeStage(-150);
  await page.waitForFunction(() => document.querySelector('#pvCount').textContent === '2 / 2', null, { timeout: 5000 });
  await page.waitForFunction(() => { const i = document.querySelector('#pvImg'); return i && i.complete && i.naturalWidth > 0; }, null, { timeout: 20000 });
  await page.waitForTimeout(400);
  assert.deepEqual(await shownSize(), { w: savedItem.photos[1].w, h: savedItem.photos[1].h }, '왼쪽으로 밀면 다음 사진');
  assert.equal(await pvShift(), 0, '넘긴 뒤 사진은 화면 가운데로');
  await shot(page, 'photo-05-swipe-next.png');

  // 오른쪽으로 밀면 이전 사진
  await swipeStage(150);
  await page.waitForFunction(() => document.querySelector('#pvCount').textContent === '1 / 2', null, { timeout: 5000 });
  await page.waitForFunction(() => { const i = document.querySelector('#pvImg'); return i && i.complete && i.naturalWidth > 0; }, null, { timeout: 20000 });
  await page.waitForTimeout(400);
  assert.deepEqual(await shownSize(), { w: savedItem.photos[0].w, h: savedItem.photos[0].h }, '오른쪽으로 밀면 이전 사진');
  await shot(page, 'photo-06-swipe-prev.png');

  // 살짝만 밀면 넘어가지 않고 제자리로 (문턱 45px)
  await swipeStage(-22, 0, { gap: 16 });
  await page.waitForTimeout(400);
  assert.equal(await pvCount(), '1 / 2', '살짝 미는 것만으로는 넘어가지 않는다');
  assert.equal(await pvShift(), 0, '모자라게 밀면 제자리로 돌아온다');

  // 세로로 밀면 사진은 그대로 (사진 넘기기와 겹치지 않는다)
  await swipeStage(0, -120);
  await page.waitForTimeout(400);
  assert.equal(await pvCount(), '1 / 2', '세로로 밀면 사진은 그대로');

  // 미는 동안에는 사진이 손가락을 따라온다
  const stageBox = await page.locator('#pvStage').boundingBox();
  const swipeCx = Math.round(stageBox.x + stageBox.width / 2);
  const swipeCy = Math.round(stageBox.y + stageBox.height / 2);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: swipeCx, y: swipeCy, id: 1 }] });
  for (let i = 1; i <= 4; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: swipeCx - i * 10, y: swipeCy, id: 1 }] });
    await page.waitForTimeout(40);
  }
  const followShift = await pvShift();
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  assert.ok(followShift <= -20 && followShift >= -45, `미는 동안 사진이 손가락을 따라온다: ${followShift}px`);
  await page.waitForTimeout(400);
  assert.equal(await pvCount(), '1 / 2', '40px만 밀었다 놓으면 그대로');
  assert.equal(await pvShift(), 0, '놓으면 제자리로');

  // ‹ › 버튼은 스와이프 손잡이를 붙잡지 않는다 (버튼 클릭 그대로)
  await page.click('[data-act="photo-next"]');
  await page.waitForFunction(() => document.querySelector('#pvCount').textContent === '2 / 2', null, { timeout: 5000 });
  await page.click('[data-act="photo-prev"]');
  await page.waitForFunction(() => document.querySelector('#pvCount').textContent === '1 / 2', null, { timeout: 5000 });
  await page.click('[data-act="close-photos"]');
  await page.waitForFunction(() => document.querySelector('#photoViewer').hidden);

  // ── 5-5. 사진 오프라인 ───────────────────────
  step('5-5. 사진 오프라인 — 한 번 열어 두면 인터넷 없이도 보인다');
  const phCtx = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    locale: 'ko-KR', timezoneId: 'Asia/Seoul',
  });
  const phPage = await phCtx.newPage();
  phPage.setDefaultTimeout(20000);
  phPage.on('pageerror', (e) => errors.push(`photo pageerror: ${e.message}`));
  phPage.on('console', (m) => { if (m.type() === 'error') errors.push(`photo console: ${m.text()}`); });

  const photoCacheCount = (p) => p.evaluate(async () => new Promise((resolve) => {
    const req = indexedDB.open('triphelper-photos-v1', 1);
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('photos')) { resolve(0); return; }
      const c = db.transaction('photos', 'readonly').objectStore('photos').count();
      c.onsuccess = () => resolve(c.result);
      c.onerror = () => resolve(0);
    };
    req.onerror = () => resolve(0);
  }));

  await phPage.goto(`${base}/t/${tripBefore.code}`, { waitUntil: 'networkidle' });
  await phPage.waitForFunction(() => document.querySelector('#tripName').textContent.includes('스페인'));
  await phPage.evaluate(async () => { await navigator.serviceWorker.register('/sw.js'); });
  await phPage.reload({ waitUntil: 'networkidle' });
  await phPage.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 20000 });
  // 온라인에서 연 것만으로 사진이 폰(IndexedDB)에 미리 저장된다
  let photoCachedOnline = 0;
  for (let i = 0; i < 60; i++) {
    photoCachedOnline = await photoCacheCount(phPage);
    if (photoCachedOnline >= 2) break;
    await phPage.waitForTimeout(250);
  }
  assert.ok(photoCachedOnline >= 2, `온라인에서 미리 받아 둔 사진: ${photoCachedOnline}장`);

  await phCtx.setOffline(true);
  await phPage.reload({ waitUntil: 'domcontentloaded' });
  await phPage.waitForSelector('#tabbar');
  await phPage.waitForFunction(() => {
    const img = document.querySelector('.itn-photos img[data-photo]');
    return img && img.complete && img.naturalWidth > 0;
  }, null, { timeout: 20000 });
  assert.match(await phPage.textContent('#offlineBar'), /오프라인 모드/);
  assert.equal(await phPage.locator('.itn-photo-n').first().textContent(), '2');
  await shot(phPage, 'photo-05-offline-card.png');
  await phPage.locator('.itn-photo-btn').first().click();
  await phPage.waitForSelector('#photoViewer:not([hidden])');
  await phPage.waitForFunction(() => { const i = document.querySelector('#pvImg'); return i && i.complete && i.naturalWidth > 0; }, null, { timeout: 20000 });
  assert.equal(await phPage.textContent('#pvCount'), '1 / 2');
  await shot(phPage, 'photo-06-offline-viewer.png');
  await phPage.click('[data-act="close-photos"]');
  await phCtx.close();

  // 데이터 아끼기에서는 미리 받지 않고, ↻ 를 누를 때만 받아 둔다
  const saverCtx = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    locale: 'ko-KR', timezoneId: 'Asia/Seoul',
  });
  await saverCtx.addInitScript(() => { try { localStorage.setItem('triphelper_data_saver_v1', '1'); } catch { /* ignore */ } });
  const saverPage = await saverCtx.newPage();
  saverPage.setDefaultTimeout(20000);
  saverPage.on('pageerror', (e) => errors.push(`saver pageerror: ${e.message}`));
  await saverPage.goto(`${base}/t/${tripBefore.code}`, { waitUntil: 'networkidle' });
  await saverPage.waitForFunction(() => document.querySelector('#tripName').textContent.includes('스페인'));
  await saverPage.waitForTimeout(1600);
  assert.equal(await photoCacheCount(saverPage), 0, '데이터 아끼기 중에는 사진을 미리 받지 않는다');
  await saverPage.click('#btnRefresh');
  let cachedAfterRefresh = 0;
  for (let i = 0; i < 60; i++) {
    cachedAfterRefresh = await photoCacheCount(saverPage);
    if (cachedAfterRefresh >= 2) break;
    await saverPage.waitForTimeout(250);
  }
  assert.ok(cachedAfterRefresh >= 2, `↻ 를 누르면 사진을 받아 둔다 (받은 사진 ${cachedAfterRefresh}장)`);
  await saverCtx.close();

  // 사진 빼기 — 모달에서 빼고 저장하면 서버에서도 지운다
  await photoCard.locator('[data-act="edit-itinerary"]').click();
  await page.waitForSelector('#itPhotoGrid .photo-tile');
  await page.waitForTimeout(600);
  await page.click('#itPhotoGrid .photo-tile:first-child .photo-x');
  await page.waitForTimeout(200);
  assert.match(await page.textContent('#itPhotoAdd'), /1\/5/);
  await page.click('[data-act="save-itinerary"]');
  await page.waitForFunction(() => !document.querySelector('#sheetLayer').classList.contains('is-open'), null, { timeout: 20000 });
  await page.waitForTimeout(500);
  const afterRemove = (await api(`/api/trips/${tripBefore.id}`)).data.itinerary.find((i) => i.id === photoItem.id);
  assert.equal(afterRemove.photos.length, 1, '뺀 사진은 서버에서도 지워진다');
  assert.equal(await photoCard.locator('.itn-photo-n').textContent(), '1');

  // ── 6. 친구 5명 여행 ─────────────────────────
  step('6. 친구 5명 새 여행 → 5명 균등 + 3명 부분 분담 정산');
  const PIN_OSAKA = '5721'; // 테스트 전용 4자리 (실제 비밀번호와 무관)
  await page.click('#btnTripSwitch');
  await page.waitForSelector('[data-act="new-trip"]');
  await shot(page, '10-trip-switch.png');
  await page.click('[data-act="new-trip"]');
  await page.waitForSelector('#ntName');
  await page.fill('#ntName', '🇯🇵 오사카 친구 여행');
  await page.fill('#ntPin', PIN_OSAKA);
  await page.fill('#ntSub', '친구 5명 우정 여행');
  await page.fill('#ntStart', '2027-01-10');
  await page.fill('#ntEnd', '2027-01-13');
  await page.selectOption('#ntCur', 'JPY');
  await page.fill('#ntRate', '9.2');
  await page.click('#ntTemplate button[data-tpl="friends"]');
  await page.waitForTimeout(200);
  await shot(page, '11-new-trip-friends.png');
  await page.click('[data-act="create-trip"]');
  await page.waitForFunction(() => document.querySelector('#tripName').textContent.includes('오사카'), null, { timeout: 15000 });
  await page.waitForTimeout(600);

  // 새 여행은 첫 탭(일정)으로 열린다 → 정산 탭에서 참여자 확인
  assert.match(await page.getAttribute('#tabbar .tab[data-tab="plan"]', 'class'), /is-active/);
  await page.click('#tabbar .tab[data-tab="settle"]');
  await page.waitForSelector('#peopleStrip');
  await page.waitForTimeout(250);
  const friendChips = await page.$$('#peopleStrip .person-chip:not(.is-add)');
  assert.equal(friendChips.length, 5, '친구 5명 칩');
  const newTrip = await page.evaluate(() => {
    const c = JSON.parse(localStorage.getItem('triphelper_offline_cache_v1') || '{}');
    return (c.trips || []).find((t) => t.name.includes('오사카'));
  });
  assert.ok(newTrip && newTrip.locked, '새 여행은 4자리 비밀번호로 잠겨 있다');
  assert.equal(newTrip.participantCount, 5);

  // 5명 균등: 300,000원
  await page.click('#btnAdd');
  await page.waitForSelector('#exTitle');
  await page.fill('#exTitle', '료칸 2박');
  await page.fill('#exAmount', '300000');
  await page.click('#exCur button[data-val="base"]');
  await page.click('[data-act="save-expense"]');
  await page.waitForTimeout(700);

  // 3명만 부담: 택시 90,000원 (친구1,2,3)
  await page.click('#btnAdd');
  await page.fill('#exTitle', '택시');
  await page.fill('#exAmount', '90000');
  await page.click('#exCur button[data-val="base"]');
  await page.click('#exPayers .chip >> nth=1');
  await page.click('.radio[data-mode="select"]');
  await page.waitForTimeout(250);
  const selRows = await page.$$('#exExtra [data-sel]');
  assert.equal(selRows.length, 5);
  await (await selRows[3]).click();
  await (await selRows[4]).click();
  await page.waitForTimeout(250);
  await shot(page, '12-split-select.png');
  await page.click('[data-act="save-expense"]');
  await page.waitForTimeout(800);

  const friendsTrip = await (await fetch(`${base}/api/trips/${newTrip.id}`, {
    headers: { 'X-Trip-Pin-Token': await page.evaluate(() => localStorage.getItem('trip-helper:pin-token')) },
  })).json();
  assert.equal(friendsTrip.settlement.totalKrw, 390000);
  const fNet = Object.fromEntries(friendsTrip.settlement.participants.map((p) => [p.name, p.net]));
  assert.equal(fNet['친구 1'], 210000);
  assert.equal(fNet['친구 2'], 0);
  assert.equal(fNet['친구 3'], -90000);
  assert.equal(fNet['친구 4'], -60000);
  assert.equal(fNet['친구 5'], -60000);
  assert.equal(friendsTrip.settlement.transfers.length, 3);

  const friendView = await page.textContent('#view');
  assert.match(friendView, /210,000/, '정산할 금액 210,000원');
  const transferRows = await page.$$('.transfer');
  assert.equal(transferRows.length, 3, '송금 3건');
  await shot(page, '13-friends-settle.png');

  // ── 7. 두 기기 동기화 ────────────────────────
  step('7. 두 기기 동시 사용 — 5초 안에 자동 반영');
  const ctx2 = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'ko-KR' });
  const page2 = await ctx2.newPage();
  page2.on('pageerror', (e) => errors.push(`page2 pageerror: ${e.message}`));
  page2.on('console', (m) => { if (m.type() === 'error') errors.push(`page2 console: ${m.text()}`); });
  await page2.goto(`${base}/t/${friendsTrip.code}`, { waitUntil: 'networkidle' });
  await page2.waitForSelector('#tabbar');
  // 잠긴 여행 링크이므로 그 여행의 비밀번호를 묻는다 (어느 여행인지 이름을 보여 준다)
  await page2.waitForSelector('#lockScreen.is-open', { timeout: 12000 });
  assert.match(await page2.textContent('#lockTitle'), /오사카/);
  for (const d of PIN_OSAKA) await page2.click(`#lockPad [data-key="${d}"]`);
  await page2.waitForFunction(() => document.querySelector('#tripName').textContent.includes('오사카'), null, { timeout: 15000 });
  assert.ok(!(await page2.getAttribute('#lockScreen', 'class')).includes('is-open'), '비밀번호를 넣으면 열린다');
  assert.match(await page2.evaluate(() => localStorage.getItem('trip-helper:pin-token')), /^t1\./);
  await page2.click('#tabbar .tab[data-tab="settle"]');
  await page2.waitForSelector('.hero');
  await page2.waitForTimeout(250);
  assert.match(await page2.textContent('#view'), /390,000/);

  // 기기 2 에서 지출 추가 → 기기 1 이 폴링으로 받는다
  await page2.click('#btnAdd');
  await page2.waitForSelector('#exTitle');
  await page2.fill('#exTitle', '편의점');
  await page2.fill('#exAmount', '5000');
  await page2.click('#exCur button[data-val="base"]');
  await page2.click('[data-act="save-expense"]');
  await page2.waitForTimeout(600);

  await page.waitForFunction(() => document.querySelector('#view').textContent.includes('편의점'), null, { timeout: 12000 });
  assert.match(await page.textContent('#view'), /395,000/);
  await shot(page, '14-sync.png');
  await ctx2.close(); // 이후 PIN 잠금 단계에서 예전 기기가 401 을 받지 않도록 정리

  // ── 8. 여행 전환 복귀 ────────────────────────
  step('8. 여행 전환으로 스페인 여행 복귀');
  await page.click('#btnTripSwitch');
  await page.waitForSelector('[data-act="switch-trip"]');
  const rows = await page.$$('[data-act="switch-trip"]');
  await (await rows[rows.length - 1]).click();
  await page.waitForTimeout(800);
  assert.match(await page.textContent('#tripName'), /스페인/);
  await page.click('#tabbar .tab[data-tab="settle"]');
  await page.waitForSelector('.hero');
  await page.waitForTimeout(250);
  assert.match(await page.textContent('#view'), /김家/);

  // ── 8-1. ?trip=코드 로 바로 열기 ─────────────
  step('8-1. ?trip=코드 링크로 바로 열기');
  await page.goto(`${base}/?trip=${friendsTrip.code}`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#tabbar');
  await page.waitForFunction(() => document.querySelector('#tripName').textContent.includes('오사카'));
  await page.click('#tabbar .tab[data-tab="settle"]');
  await page.waitForSelector('.hero');
  await page.waitForTimeout(250);
  assert.match(await page.textContent('#view'), /395,000/, '링크로 연 여행의 총 지출');

  // ── 9. PWA ───────────────────────────────────
  step('9. PWA · 홈 화면 추가 준비 상태');
  const manifestHref = await page.getAttribute('link[rel="manifest"]', 'href');
  assert.equal(manifestHref, '/manifest.webmanifest');
  const iconHref = await page.getAttribute('link[rel="apple-touch-icon"]', 'href');
  assert.equal(iconHref, '/icons/apple-touch-icon.png');
  const swReady = await page.evaluate(async () => {
    if (!('serviceWorker' in navigator)) return 'unsupported';
    try {
      const reg = await navigator.serviceWorker.register('/sw.js');
      return reg ? 'registered' : 'none';
    } catch (e) { return 'error: ' + e.message; }
  });
  assert.equal(swReady, 'registered');
  // 오프라인용 프리캐시에 나눔스퀘어라운드 폰트가 실제로 들어갔는지
  const precachedFonts = await page.evaluate(async () => {
    for (let i = 0; i < 30; i++) {
      for (const key of await caches.keys()) {
        const cache = await caches.open(key);
        const paths = (await cache.keys()).map((r) => new URL(r.url).pathname);
        if (paths.includes('/fonts/NanumSquareRoundR.woff2') && paths.includes('/fonts/NanumSquareRoundB.woff2')) {
          return { cache: key, paths: paths.filter((p) => p.startsWith('/fonts/')) };
        }
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    return null;
  });
  assert.ok(precachedFonts, '폰트 프리캐시 없음 (오프라인 로드 불가)');
  assert.equal(precachedFonts.cache, 'trip-helper-v23', `캐시 버전: ${precachedFonts.cache}`);
  console.log(`   프리캐시: ${precachedFonts.cache} → ${precachedFonts.paths.join(', ')}`);
  const viewport = await page.getAttribute('meta[name="viewport"]', 'content');
  assert.match(viewport, /viewport-fit=cover/);
  assert.match(viewport, /maximum-scale=1/);

  // ── 9-5. 오프라인 모드 ───────────────────────
  step('9-5. 오프라인 — 저장해 둔 여행으로 일정·정산·환율 계산 · 저장은 친절한 안내');
  const offCtx = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    locale: 'ko-KR', timezoneId: 'Asia/Seoul',
  });
  const offPage = await offCtx.newPage();
  offPage.setDefaultTimeout(15000);
  offPage.on('pageerror', (e) => errors.push(`offline pageerror: ${e.message}`));
  offPage.on('console', (m) => { if (m.type() === 'error') errors.push(`offline console: ${m.text()}`); });

  // (1) 온라인에서 한 번 열면 여행 목록·상세가 폰에 저장된다
  await offPage.goto(`${base}/t/${tripBefore.code}`, { waitUntil: 'networkidle' });
  await offPage.waitForFunction(() => document.querySelector('#tripName').textContent.includes('스페인'));
  await offPage.evaluate(async () => { await navigator.serviceWorker.register('/sw.js'); });
  await offPage.reload({ waitUntil: 'networkidle' });
  await offPage.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 15000 });
  const cachedOnline = await offPage.evaluate(() => {
    const raw = localStorage.getItem('triphelper_offline_cache_v1');
    if (!raw) return null;
    const c = JSON.parse(raw);
    return { trips: c.trips.map((t) => t.code), details: Object.keys(c.tripsById || {}), savedAt: c.savedAt };
  });
  assert.ok(cachedOnline, '오프라인 캐시가 폰에 저장된다');
  assert.ok(cachedOnline.trips.includes(tripBefore.code), `캐시된 여행 목록: ${cachedOnline.trips.join(',')}`);
  assert.ok(cachedOnline.details.length > 0, '여행 상세(일정·정산)도 함께 저장');
  assert.ok(cachedOnline.savedAt, '저장 시각 기록');

  // (2) 오프라인 새로고침 — 공유 링크 경로(/t/CODE)에서도 앱이 뜨고 저장 내용을 그린다
  await offCtx.setOffline(true);
  assert.equal(await offPage.evaluate(() => navigator.onLine), false, '오프라인 전환');
  await offPage.reload({ waitUntil: 'domcontentloaded' });
  await offPage.waitForSelector('#tabbar');
  await offPage.waitForFunction(() => document.querySelector('#offlineBar') && !document.querySelector('#offlineBar').hidden, null, { timeout: 12000 });
  assert.match(await offPage.textContent('#offlineBar'), /오프라인 모드 · 마지막 저장 내용 표시 중/, '오프라인 배지');
  assert.match(await offPage.textContent('#tripName'), /스페인/, '저장해 둔 여행이 그대로 열린다');
  assert.doesNotMatch(await offPage.getAttribute('#lockScreen', 'class'), /is-open/, '잠금 화면으로 막히지 않는다');
  assert.doesNotMatch(await offPage.textContent('#view'), /불러오지 못했어요/, '오프라인 오류 화면 없음');

  // 일정 탭
  const offPlan = await offPage.textContent('#view');
  assert.match(offPlan, /마드리드 바라하스 공항/, '오프라인 일정 탭');
  assert.match(offPlan, /프라도 미술관/);
  assert.match(offPlan, /Day 1/);
  await shot(offPage, '19-offline-plan.png');

  // 정산 탭
  await offPage.click('#tabbar .tab[data-tab="settle"]');
  await offPage.waitForSelector('.hero');
  await offPage.waitForTimeout(300);
  const offSettle = await offPage.textContent('#view');
  assert.match(offSettle, /총 지출/, '오프라인 정산 탭');
  assert.match(offSettle, /김家/);
  assert.match(offSettle, /1 EUR = 1,471\.88원/);

  // 환율 계산기 — €10 → 원화
  await offPage.click('#tabbar .tab[data-tab="rate"]');
  await offPage.waitForSelector('#cvLocal');
  await offPage.waitForTimeout(250);
  await offPage.fill('#cvLocal', '10');
  await offPage.waitForTimeout(150);
  assert.equal(await offPage.inputValue('#cvKrw'), '14,719', '오프라인 환율 계산 €10 → 14,719원');
  await shot(offPage, '20-offline-rate.png');
  await offPage.click('#view [data-act="rate-clear"]');

  // 네이버 환율 불러오기 → 친절한 안내(튕기지 않음)
  await offPage.click('#btnRateFetch');
  await offPage.waitForTimeout(600);
  assert.match(await offPage.textContent('#toast'), /인터넷이 연결되면 환율을 불러올 수 있어요/);

  // 지출 저장 시도 → 친절한 안내 + 입력 시트는 그대로(입력 내용 보존)
  await offPage.click('#tabbar .tab[data-tab="settle"]');
  await offPage.waitForTimeout(300);
  await offPage.click('#btnAdd');
  await offPage.waitForSelector('#exTitle');
  await offPage.fill('#exTitle', '오프라인 테스트');
  await offPage.fill('#exAmount', '10');
  await offPage.click('[data-act="save-expense"]');
  await offPage.waitForTimeout(700);
  assert.match(await offPage.textContent('#toast'), /인터넷이 연결되면 저장할 수 있어요/);
  assert.match(await offPage.getAttribute('#sheetLayer', 'class'), /is-open/, '저장 실패해도 입력 시트 유지');
  assert.equal(await offPage.inputValue('#exTitle'), '오프라인 테스트');
  await offPage.click('.sheet-close');
  await offPage.waitForTimeout(400);

  // 일정 붙여넣기 — 오프라인에서도 파서가 브라우저에서 돌아 미리보기는 되고, 반영은 친절한 안내
  await offPage.click('#tabbar .tab[data-tab="settings"]');
  await offPage.waitForSelector('#bulkText');
  await offPage.fill('#bulkText', 'Day 1 10:00 오프라인 미술관');
  await offPage.click('[data-act="bulk-preview"]');
  await offPage.waitForSelector('#bulkPreview .bulk-item');
  assert.match(await offPage.textContent('.bulk-summary'), /총 1개 일정/, '오프라인에서도 로컬 파서로 미리보기');
  assert.match(await offPage.textContent('#bulkPreview'), /오프라인 미술관/);
  await offPage.click('[data-act="bulk-apply"]');
  await offPage.waitForTimeout(700);
  assert.match(await offPage.textContent('#toast'), /오프라인 상태예요\. 인터넷이 연결되면 일정을 등록할 수 있어요/);
  assert.match(await offPage.textContent('#bulkPickCount'), /1개 선택/, '실패해도 미리보기·선택은 유지');
  await offPage.click('#tabbar .tab[data-tab="settle"]');
  await offPage.waitForTimeout(300);

  // (3) 다시 온라인 → 배지 해제 + 서버 내용으로 자동 동기화
  await offCtx.setOffline(false);
  await offPage.waitForFunction(() => document.querySelector('#offlineBar').hidden, null, { timeout: 15000 });
  assert.equal(await offPage.evaluate(() => navigator.onLine), true);
  const offTripNow = (await api(`/api/trips/${tripBefore.id}`)).data;
  const pollExpense = await fetch(`${base}/api/trips/${tripBefore.id}/expenses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '온라인 복구 확인', amount: 4, currency: 'local', payerId: offTripNow.participants[0].id, split: { mode: 'even' }, date: '2026-12-21' }),
  });
  assert.equal(pollExpense.status, 201);
  await offPage.waitForFunction(() => document.querySelector('#view').textContent.includes('온라인 복구 확인'), null, { timeout: 12000 });

  // (4) 여행 삭제 → 폰에 저장한 그 여행도 바로 사라진다
  await offPage.click('#tabbar .tab[data-tab="settle"]');
  await offPage.waitForTimeout(200);
  const tempTrip = await fetch(`${base}/api/trips`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '🗑️ 캐시 정리 테스트', startDate: '2027-05-01', endDate: '2027-05-03', localCurrency: 'EUR', exchangeRate: 1500, template: 'twoFamilies' }),
  }).then((r) => r.json());
  await offPage.goto(`${base}/t/${tempTrip.code}`, { waitUntil: 'networkidle' });
  await offPage.waitForFunction(() => document.querySelector('#tripName').textContent.includes('캐시 정리'));
  const beforeDel = await offPage.evaluate(() => JSON.parse(localStorage.getItem('triphelper_offline_cache_v1')).trips.map((t) => t.code));
  assert.ok(beforeDel.includes(tempTrip.code), '캐시에 새 여행도 저장');
  await offPage.click('#tabbar .tab[data-tab="settings"]');
  await offPage.waitForSelector('[data-act="delete-trip"]');
  await offPage.click('[data-act="delete-trip"]');
  await offPage.waitForSelector('[data-act="confirm-yes"]');
  await offPage.click('[data-act="confirm-yes"]');
  await offPage.waitForTimeout(1200);
  const afterDel = await offPage.evaluate(() => {
    const raw = localStorage.getItem('triphelper_offline_cache_v1');
    return raw ? JSON.parse(raw) : null;
  });
  assert.ok(afterDel, '다른 여행이 남아 있으니 캐시는 유지');
  assert.ok(!afterDel.trips.some((t) => t.code === tempTrip.code), '삭제한 여행은 폰 캐시에서 제거');
  assert.ok(!afterDel.tripsById[tempTrip.id], '삭제한 여행 상세도 제거');

  // (5) 다른 기기에서 지운 여행은 다음 목록 동기화에서 정리
  const ghostTrip = await fetch(`${base}/api/trips`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '🧹 다른 기기 삭제 테스트', startDate: '2027-06-01', endDate: '2027-06-03', localCurrency: 'EUR', exchangeRate: 1500, template: 'twoFamilies' }),
  }).then((r) => r.json());
  await offPage.goto(base, { waitUntil: 'networkidle' });
  await offPage.waitForTimeout(700);
  const withGhost = await offPage.evaluate(() => JSON.parse(localStorage.getItem('triphelper_offline_cache_v1')).trips.map((t) => t.code));
  assert.ok(withGhost.includes(ghostTrip.code), '목록을 받으면 캐시에 들어온다');
  assert.equal((await fetch(`${base}/api/trips/${ghostTrip.id}`, { method: 'DELETE' })).status, 200);
  await offPage.goto(base, { waitUntil: 'networkidle' });
  await offPage.waitForTimeout(800);
  const afterGhost = await offPage.evaluate(() => JSON.parse(localStorage.getItem('triphelper_offline_cache_v1')).trips.map((t) => t.code));
  assert.ok(!afterGhost.includes(ghostTrip.code), '서버에서 사라진 여행은 폰 캐시에서도 사라진다');
  await offCtx.close();

  // ── 9-6. 데이터 아끼기(수동 동기화) ───────────────
  step('9-6. 데이터 아끼기 — 5초 자동 확인 정지 · 직접 새로고침할 때만 맞춘다');
  const dsCtx = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    locale: 'ko-KR', timezoneId: 'Asia/Seoul',
  });
  const dsPage = await dsCtx.newPage();
  dsPage.setDefaultTimeout(15000);
  dsPage.on('pageerror', (e) => errors.push(`datasaver pageerror: ${e.message}`));
  dsPage.on('console', (m) => { if (m.type() === 'error') errors.push(`datasaver console: ${m.text()}`); });
  let pollHits = 0;
  dsPage.on('request', (r) => {
    try { if (/\/api\/trips\/[^/]+\/poll$/.test(new URL(r.url()).pathname)) pollHits += 1; } catch { /* ignore */ }
  });

  // 데이터 아끼기는 기기별 스위치 — 처음에는 꺼져 있고 5초 폴링이 돈다
  await dsPage.goto(`${base}/t/${tripBefore.code}`, { waitUntil: 'networkidle' });
  await dsPage.waitForFunction(() => document.querySelector('#tripName').textContent.includes('스페인'));
  await dsPage.click('#tabbar .tab[data-tab="settings"]');
  await dsPage.waitForSelector('#dataSaverToggle');
  assert.equal(await dsPage.getAttribute('#dataSaverToggle', 'aria-checked'), 'false', '기본은 꺼짐(자동 동기화)');
  assert.equal(await dsPage.evaluate(() => localStorage.getItem('triphelper_data_saver_v1')), null);
  pollHits = 0;
  await dsPage.waitForTimeout(5500);
  assert.ok(pollHits >= 1, `자동 동기화 중에는 5초 폴링이 돈다: ${pollHits}건`);

  // ON — 스위치·저장 키·상단 배지
  await dsPage.click('#dataSaverToggle');
  await dsPage.waitForTimeout(300);
  assert.equal(await dsPage.getAttribute('#dataSaverToggle', 'aria-checked'), 'true', '스위치 ON');
  assert.equal(await dsPage.evaluate(() => localStorage.getItem('triphelper_data_saver_v1')), '1', '기기별 localStorage 에 저장');
  await dsPage.waitForFunction(() => document.querySelector('#offlineBar') && !document.querySelector('#offlineBar').hidden, null, { timeout: 5000 });
  assert.match(await dsPage.textContent('#offlineBar'), /데이터 아끼기 · 수동 동기화/, '상단 배지');
  assert.match(await dsPage.textContent('#offlineWhen'), /\d{2}:\d{2} 저장/, '마지막 저장 시각');
  assert.match(await dsPage.textContent('#syncText'), /수동 동기화/, '설정 탭 배지도 수동 동기화');
  await shot(dsPage, '21-data-saver-on.png');

  // 다른 곳에서 지출을 넣어도 6초 동안 폴링 0건 · 화면에 자동 반영되지 않는다
  pollHits = 0;
  const dsTripNow = (await api(`/api/trips/${tripBefore.id}`)).data;
  const dsPost = await fetch(`${base}/api/trips/${tripBefore.id}/expenses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '데이터 아끼기 확인', amount: 7, currency: 'local', payerId: dsTripNow.participants[0].id, split: { mode: 'even' }, date: '2026-12-22' }),
  });
  assert.equal(dsPost.status, 201, '다른 기기(API)에서 지출 저장');
  await dsPage.click('#tabbar .tab[data-tab="settle"]');
  await dsPage.waitForTimeout(6200);
  assert.equal(pollHits, 0, `데이터 아끼기 중 폴링 요청 0건 (실제 ${pollHits}건)`);
  assert.doesNotMatch(await dsPage.textContent('#view'), /데이터 아끼기 확인/, '자동으로 반영되지 않는다(데이터 절약)');

  // 오른쪽 위 새로고침(↻)을 직접 누르면 서버에서 최신 지출이 바로 반영 + 캐시 갱신
  await dsPage.click('#btnRefresh');
  await dsPage.waitForFunction(() => document.querySelector('#view').textContent.includes('데이터 아끼기 확인'), null, { timeout: 12000 });
  assert.match(await dsPage.textContent('#toast'), /최신 상태로 불러왔어요/);
  assert.equal(pollHits, 0, '직접 새로고침은 폴링이 아니라 1회 조회');
  const dsCache = await dsPage.evaluate(() => {
    const c = JSON.parse(localStorage.getItem('triphelper_offline_cache_v1') || 'null');
    if (!c) return null;
    const summary = (c.trips || []).find((t) => String(t.name || '').includes('스페인'));
    const full = summary ? (c.tripsById || {})[summary.id] : null;
    return { savedAt: c.savedAt, titles: ((full && full.expenses) || []).map((e) => e.title) };
  });
  assert.ok(dsCache && dsCache.savedAt, '폰 캐시 유지');
  assert.ok(dsCache.titles.includes('데이터 아끼기 확인'), '직접 새로고침하면 폰 캐시도 최신으로 갱신');
  await shot(dsPage, '22-data-saver-refresh.png');

  // 새로고침(reload) — 캐시가 있으면 서버에 먼저 묻지 않고 바로 열린다
  let tripGets = 0;
  const countTripGets = (r) => {
    try { if (new URL(r.url()).pathname.startsWith('/api/trips')) tripGets += 1; } catch { /* ignore */ }
  };
  dsPage.on('request', countTripGets);
  await dsPage.reload({ waitUntil: 'domcontentloaded' });
  await dsPage.waitForFunction(() => document.querySelector('#tripName').textContent.includes('스페인'), null, { timeout: 12000 });
  await dsPage.click('#tabbar .tab[data-tab="settle"]');
  await dsPage.waitForFunction(() => document.querySelector('#view').textContent.includes('데이터 아끼기 확인'), null, { timeout: 12000 });
  await dsPage.waitForTimeout(400);
  dsPage.off('request', countTripGets);
  assert.equal(tripGets, 0, `캐시로 바로 열린다 — 여행 데이터 요청 ${tripGets}건`);
  assert.match(await dsPage.textContent('#offlineBar'), /데이터 아끼기 · 수동 동기화/, '새로고침 뒤에도 배지 유지');

  // OFF — 키를 지우고 5초 자동 동기화로 복귀(다른 곳에서 넣은 지출이 저절로 들어온다)
  await dsPage.click('#tabbar .tab[data-tab="settings"]');
  await dsPage.waitForSelector('#dataSaverToggle');
  await dsPage.click('#dataSaverToggle');
  await dsPage.waitForTimeout(300);
  assert.equal(await dsPage.getAttribute('#dataSaverToggle', 'aria-checked'), 'false', '스위치 OFF');
  assert.equal(await dsPage.evaluate(() => localStorage.getItem('triphelper_data_saver_v1')), null, '기기 저장값 삭제');
  await dsPage.waitForFunction(() => document.querySelector('#offlineBar').hidden, null, { timeout: 5000 });
  pollHits = 0;
  const dsTripNow2 = (await api(`/api/trips/${tripBefore.id}`)).data;
  const dsPost2 = await fetch(`${base}/api/trips/${tripBefore.id}/expenses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '자동 동기화 복귀 확인', amount: 3, currency: 'local', payerId: dsTripNow2.participants[0].id, split: { mode: 'even' }, date: '2026-12-23' }),
  });
  assert.equal(dsPost2.status, 201);
  await dsPage.click('#tabbar .tab[data-tab="settle"]');
  await dsPage.waitForFunction(() => document.querySelector('#view').textContent.includes('자동 동기화 복귀 확인'), null, { timeout: 12000 });
  assert.ok(pollHits >= 1, `자동 동기화 복귀 — 5초 폴링 ${pollHits}건`);
  await shot(dsPage, '23-data-saver-off.png');
  await dsCtx.close();

  // ── 9-1. 마지막 여행 삭제 → 새 여행 안내 ─────
  step('9-1. 여행을 모두 지우면 새 여행 안내');
  for (let i = 0; i < 2; i++) {
    await page.click('#tabbar .tab[data-tab="settings"]');
    await page.waitForSelector('[data-act="delete-trip"]');
    await page.click('[data-act="delete-trip"]');
    await page.waitForSelector('[data-act="confirm-yes"]');
    await page.click('[data-act="confirm-yes"]');
    await page.waitForTimeout(900);
  }
  const left = (await api('/api/trips')).data.trips.length;
  assert.equal(left, 0, '모든 여행이 삭제됨');
  const cacheAfterAll = await page.evaluate(() => localStorage.getItem('triphelper_offline_cache_v1'));
  assert.equal(cacheAfterAll, null, '여행이 모두 사라지면 폰의 오프라인 캐시 키도 삭제');
  // 모든 여행을 지우면 '초대 코드 / 새 여행' 안내가 보인다 (목록 0개)
  await page.waitForSelector('[data-act="new-trip"]', { timeout: 8000 });
  assert.match(await page.textContent('#view'), /초대 코드로 여행 열기/);
  assert.match(await page.textContent('#view'), /새 여행 만들기/);
  await shot(page, '15-empty-welcome.png');

  // 초대 코드 입력 화면 — 없는 코드는 친절한 안내
  await page.click('[data-act="join-trip"]');
  await page.waitForSelector('#joinCode');
  assert.match(await page.textContent('#sheetTitle'), /초대 코드/);
  await page.fill('#joinCode', 'ZZZ999');
  await page.click('[data-act="join-go"]');
  await page.waitForTimeout(900);
  assert.match(await page.textContent('#toast'), /여행을 찾지 못했어요/);
  await page.waitForSelector('[data-act="new-trip"]');

  // ── 10. 여행별 4자리 PIN — 만들 때 정하고, 그 여행만 잠근다 ─────
  // (테스트 서버에만 쓰는 임의 숫자 — 실제 서비스 비밀번호와 무관)
  step('10. 여행별 PIN — 새 여행 만들 때 4자리 정하기 · 만든 기기는 바로 열림');
  const PIN_A = '3164';
  const PIN_A_NEW = '8429';
  const PIN_B = '7052';

  await page.click('[data-act="new-trip"]');
  await page.waitForSelector('#ntName');
  await page.fill('#ntName', '잠금 여행 A');
  await page.fill('#ntSub', 'PIN 테스트');
  await page.fill('#ntStart', '2027-08-01');
  await page.fill('#ntEnd', '2027-08-04');
  // 4자리 비밀번호를 넣지 않으면 만들 수 없다
  await page.click('[data-act="create-trip"]');
  await page.waitForTimeout(300);
  assert.match(await page.textContent('#toast'), /4자리 입장 비밀번호/);
  await page.fill('#ntPin', '12');
  await page.click('[data-act="create-trip"]');
  await page.waitForTimeout(300);
  assert.match(await page.textContent('#toast'), /4자리 입장 비밀번호/);
  await page.fill('#ntPin', PIN_A);
  await shot(page, '16-new-trip-pin.png');
  await page.click('[data-act="create-trip"]');
  await page.waitForFunction(() => document.querySelector('#tripName').textContent.includes('잠금 여행 A'), null, { timeout: 15000 });
  assert.ok(!(await page.getAttribute('#lockScreen', 'class')).includes('is-open'), '만든 기기에서는 다시 묻지 않는다');
  await page.waitForTimeout(600);

  const cachedA = await page.evaluate(() => JSON.parse(localStorage.getItem('triphelper_offline_cache_v1') || '{}'));
  const tripA = (cachedA.trips || []).find((t) => t.name === '잠금 여행 A');
  assert.ok(tripA, '만든 여행이 목록에 보인다');
  assert.equal(tripA.locked, true, '목록에 잠금 표시(locked)');
  const pageToken = await page.evaluate(() => localStorage.getItem('trip-helper:pin-token'));
  assert.match(pageToken, /^t1\./);

  // 두 번째 여행 B — 비밀번호 없이 만들고(설정에서 정하는 흐름), 지금은 누구나 목록에서 본다
  const tripB = await fetch(`${base}/api/trips`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '비번 없는 여행 B', startDate: '2027-09-01', endDate: '2027-09-03', localCurrency: 'EUR', exchangeRate: 1500, template: 'twoFamilies' }),
  }).then((r) => r.json());
  assert.ok(tripB.id && !tripB.locked, 'B 는 아직 비밀번호가 없다');

  // 새 기기(아무것도 모르는 사람) — 잠긴 A 는 목록에 없고, 비번 없는 B 만 보인다
  const guestCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'ko-KR' });
  const guest = await guestCtx.newPage();
  guest.setDefaultTimeout(20000);
  guest.on('pageerror', (e) => errors.push(`guest pageerror: ${e.message}`));
  guest.on('console', (m) => { if (m.type() === 'error') errors.push(`guest console: ${m.text()}`); });
  await guest.goto(`${base}/`, { waitUntil: 'networkidle' });
  await guest.waitForSelector('#view [data-act="open-trip"]');
  await guest.waitForTimeout(500);
  const guestText = await guest.textContent('#view');
  assert.match(guestText, /비번 없는 여행 B/, '비밀번호 없는 여행은 목록에 보인다');
  assert.doesNotMatch(guestText, /잠금 여행 A/, '잠긴 여행은 목록에 보이지 않는다');
  const guestRows = await guest.$$eval('#view [data-act="open-trip"]', (els) => els.map((e) => e.dataset.id));
  assert.deepEqual(guestRows, [tripB.id], '목록에는 B 하나만');
  assert.ok(!(await guest.getAttribute('#lockScreen', 'class')).includes('is-open'), '전역 잠금 화면은 없다');
  await shot(guest, '17-guest-list.png');

  // ── 10-1. 초대 코드로 잠긴 여행 열기 — 그 여행의 비밀번호를 묻는다 ──
  step('10-1. 초대 코드로 잠긴 여행 열기 — 여행 이름과 함께 PIN 입력');
  await guest.click('#view [data-act="join-trip"]');
  await guest.waitForSelector('#joinCode');
  await guest.fill('#joinCode', tripA.code);
  await guest.click('[data-act="join-go"]');
  await guest.waitForSelector('#lockScreen.is-open', { timeout: 15000 });
  assert.match(await guest.textContent('#lockTitle'), /잠금 여행 A/, '어느 여행인지 이름을 보여 준다');
  assert.equal(await guest.$$eval('#lockScreen .lock-dot', (els) => els.length), 4, '4자리 도트');
  assert.equal(await guest.$$eval('#lockScreen .lock-key[data-key]', (els) => els.length), 11, '0~9 + 지우기 키');
  assert.ok(await guest.$('#lockSwitch'), '다른 여행 고르기 버튼');
  await shot(guest, '18-lock-trip.png');

  // 틀린 비밀번호 → 안내 + 입력 초기화
  for (const d of '0000') await guest.click(`#lockPad [data-key="${d}"]`);
  await guest.waitForSelector('#lockMsg.is-err');
  assert.match(await guest.textContent('#lockMsg'), /비밀번호가 맞지 않아요/);
  await guest.waitForTimeout(200);
  assert.equal(await guest.$$eval('#lockDots .lock-dot.is-on', (els) => els.length), 0, '틀리면 다시 비움');
  await shot(guest, '19-lock-wrong.png');

  // 지우기 키도 동작
  for (const d of '12') await guest.click(`#lockPad [data-key="${d}"]`);
  assert.equal(await guest.$$eval('#lockDots .lock-dot.is-on', (els) => els.length), 2);
  await guest.click('#lockPad [data-key="del"]');
  assert.equal(await guest.$$eval('#lockDots .lock-dot.is-on', (els) => els.length), 1);
  await guest.click('#lockPad [data-key="del"]');

  // 맞는 비밀번호 → 열리고 그 뒤로는 목록에도 A 가 들어온다
  for (const d of PIN_A) await guest.click(`#lockPad [data-key="${d}"]`);
  await guest.waitForFunction(() => document.querySelector('#tripName').textContent.includes('잠금 여행 A'), null, { timeout: 15000 });
  assert.ok(!(await guest.getAttribute('#lockScreen', 'class')).includes('is-open'), '비밀번호를 넣으면 열린다');
  const guestToken = await guest.evaluate(() => localStorage.getItem('trip-helper:pin-token'));
  assert.ok(guestToken && guestToken.startsWith('t1.'), 'localStorage 에 토큰 저장');
  const guestListCodes = (await (await fetch(`${base}/api/trips`, { headers: { 'X-Trip-Pin-Token': guestToken } })).json()).trips.map((t) => t.code);
  assert.ok(guestListCodes.includes(tripA.code) && guestListCodes.includes(tripB.code), '연 뒤에는 목록에 A 와 B');

  // 다시 열어도 묻지 않는다 (같은 기기 토큰)
  await guest.goto(`${base}/`, { waitUntil: 'networkidle' });
  await guest.waitForSelector('#tabbar');
  await guest.waitForTimeout(900);
  assert.ok(!(await guest.getAttribute('#lockScreen', 'class')).includes('is-open'), '재접속 시 잠금 화면 없음');
  assert.match(await guest.textContent('#tripName'), /잠금 여행 A/);

  // ── 11. 설정에서 '비밀번호 설정' — 비번 없던 여행 B 를 잠근다 ──
  step('11. 설정 탭 — 비밀번호 없는 여행에 4자리 정하기');
  await page.click('#btnTripSwitch');
  await page.waitForSelector(`[data-act="switch-trip"][data-id="${tripB.id}"]`);
  await page.click(`[data-act="switch-trip"][data-id="${tripB.id}"]`);
  await page.waitForFunction(() => document.querySelector('#tripName').textContent.includes('비번 없는 여행 B'), null, { timeout: 12000 });
  await page.click('#tabbar .tab[data-tab="settings"]');
  await page.waitForSelector('#stPinSet');
  assert.match(await page.textContent('#view'), /비밀번호 설정/);
  await page.locator('#stPinSet').scrollIntoViewIfNeeded();
  await page.waitForTimeout(250);
  await shot(page, '20-settings-set-pin.png');
  await page.fill('#stPinSet', PIN_B);
  await page.click('#view [data-act="setup-pin"]');
  await page.waitForSelector('#stPinCur', { timeout: 8000 });
  assert.match(await page.textContent('#view'), /비밀번호 변경/, '설정하면 변경 폼으로 바뀐다');
  assert.match(await page.textContent('#toast'), /입장 비밀번호를 정했어요/);

  // 이제 B 는 잠겼다 — 다른 사람의 목록에서 사라진다
  const anonB = await fetch(`${base}/api/trips/${tripB.code}`);
  assert.equal(anonB.status, 401, '토큰 없는 기기에서는 B 도 잠긴다');
  await guest.click('#btnTripSwitch');
  await guest.waitForSelector('#sheetBody [data-act="switch-trip"]');
  await guest.waitForTimeout(400);
  const guestSheet = await guest.textContent('#sheetBody');
  assert.match(guestSheet, /잠금 여행 A/);
  assert.doesNotMatch(guestSheet, /비번 없는 여행 B/, '잠근 뒤에는 남의 목록에 없다');
  await guest.click('.sheet-close');
  await guest.waitForTimeout(400);

  // ── 11-1. 다른 여행을 하나 더 열기 — 초대 코드 + 그 여행의 PIN ──
  step('11-1. 두 번째 여행도 열면 한 기기에서 두 여행이 각자 열린 채로 남는다');
  await guest.goto(`${base}/t/${tripB.code}`, { waitUntil: 'networkidle' });
  await guest.waitForSelector('#lockScreen.is-open', { timeout: 15000 });
  assert.match(await guest.textContent('#lockTitle'), /비번 없는 여행 B/);
  for (const d of PIN_B) await guest.click(`#lockPad [data-key="${d}"]`);
  await guest.waitForFunction(() => document.querySelector('#tripName').textContent.includes('비번 없는 여행 B'), null, { timeout: 15000 });
  // A 로 돌아가도 다시 묻지 않는다 (토큰 하나에 두 여행)
  await guest.click('#btnTripSwitch');
  await guest.waitForSelector(`[data-act="switch-trip"][data-id="${tripA.id}"]`);
  await guest.click(`[data-act="switch-trip"][data-id="${tripA.id}"]`);
  await guest.waitForFunction(() => document.querySelector('#tripName').textContent.includes('잠금 여행 A'), null, { timeout: 12000 });
  assert.ok(!(await guest.getAttribute('#lockScreen', 'class')).includes('is-open'), 'A 는 이미 열려 있어 다시 묻지 않는다');
  await shot(guest, '21-two-trips.png');

  // ── 11-2. A 의 비밀번호를 바꾸면 A 만 다시 잠긴다 ──
  step('11-2. 비밀번호 변경 — 그 여행만 다시 잠기고 다른 여행은 그대로');
  await page.click('#btnTripSwitch');
  await page.waitForSelector(`[data-act="switch-trip"][data-id="${tripA.id}"]`);
  await page.click(`[data-act="switch-trip"][data-id="${tripA.id}"]`);
  await page.waitForFunction(() => document.querySelector('#tripName').textContent.includes('잠금 여행 A'), null, { timeout: 12000 });
  await page.click('#tabbar .tab[data-tab="settings"]');
  await page.waitForSelector('#stPinCur');
  await page.fill('#stPinCur', PIN_A);
  await page.fill('#stPinNew', PIN_A_NEW);
  await page.click('#view [data-act="change-pin"]');
  await page.waitForTimeout(900);
  assert.match(await page.textContent('#toast'), /입장 비밀번호를 바꿨어요/);
  assert.ok(await page.evaluate(() => localStorage.getItem('trip-helper:pin-token')));

  // 이 기기(guest)는 A 에서 401 → A 의 폰 저장만 지우고 A 의 잠금 화면을 띄운다
  const cacheBefore = await guest.evaluate(() => JSON.parse(localStorage.getItem('triphelper_offline_cache_v1') || '{}'));
  assert.ok(cacheBefore.tripsById && cacheBefore.tripsById[tripA.id], 'A 저장 있음');
  assert.ok(cacheBefore.tripsById && cacheBefore.tripsById[tripB.id], 'B 저장 있음');
  await guest.click('#btnRefresh');
  await guest.waitForSelector('#lockScreen.is-open', { timeout: 12000 });
  assert.match(await guest.textContent('#lockTitle'), /잠금 여행 A/);
  await guest.waitForTimeout(400);
  const cacheAfter = await guest.evaluate(() => JSON.parse(localStorage.getItem('triphelper_offline_cache_v1') || '{}'));
  assert.ok(!cacheAfter.tripsById[tripA.id], '비밀번호가 바뀐 여행의 폰 저장은 지운다');
  assert.ok(cacheAfter.tripsById[tripB.id], '다른 여행(B)의 저장은 그대로');

  for (const d of PIN_A) await guest.click(`#lockPad [data-key="${d}"]`);
  await guest.waitForSelector('#lockMsg.is-err');
  assert.match(await guest.textContent('#lockMsg'), /비밀번호가 맞지 않아요/, '바꾼 뒤에는 예전 비밀번호 불가');
  for (const d of PIN_A_NEW) await guest.click(`#lockPad [data-key="${d}"]`);
  await guest.waitForFunction(() => document.querySelector('#tripName').textContent.includes('잠금 여행 A'), null, { timeout: 15000 });

  // B 는 다시 묻지 않는다
  await guest.click('#btnTripSwitch');
  await guest.waitForSelector(`[data-act="switch-trip"][data-id="${tripB.id}"]`);
  await guest.click(`[data-act="switch-trip"][data-id="${tripB.id}"]`);
  await guest.waitForFunction(() => document.querySelector('#tripName').textContent.includes('비번 없는 여행 B'), null, { timeout: 12000 });
  assert.ok(!(await guest.getAttribute('#lockScreen', 'class')).includes('is-open'), 'B 는 그대로 열려 있다');
  await guestCtx.close();

  // ── 11-3. 일정 순서 바꾸기(드래그) · 일정 사이에 추가(+) ──
  step('11-3. 일정 카드를 잡아 순서 바꾸기 — 같은 날 안에서 · 다른 Day 로 · 다시 열어도 그대로');
  const dragTrip = await api('/api/trips', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '드래그 테스트 여행', startDate: '2026-12-26', endDate: '2026-12-28', template: 'twoFamilies', localCurrency: 'EUR', exchangeRate: 1500 }),
  });
  assert.equal(dragTrip.status, 201);
  const dragAdd = (day, time, place) => api(`/api/trips/${dragTrip.data.id}/itinerary`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ day, time, place, region: '' }),
  });
  for (const [d, t, p] of [[1, '09:00', '드래그 A'], [1, '12:00', '드래그 B'], [2, '10:00', '드래그 C'], [2, '13:00', '드래그 D']]) await dragAdd(d, t, p);

  const localCtx = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'ko-KR', timezoneId: 'Asia/Seoul',
  });
  const dragPage = await localCtx.newPage();
  dragPage.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
  dragPage.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await dragPage.goto(`${base}/t/${dragTrip.data.code}`, { waitUntil: 'networkidle' });
  await dragPage.waitForSelector('.day-block[data-day="1"] .itn');
  await dragPage.waitForTimeout(500);

  const placesOf = (day) => dragPage.$$eval(`.day-block[data-day="${day}"] .itn-place`, (els) => els.map((e) => e.textContent.trim()));
  const daysOf = () => dragPage.$$eval('.day-block .itn', (els) => els.map((e) => ({ place: e.querySelector('.itn-place').textContent.trim(), day: Number(e.closest('.day-block').dataset.day) })));
  assert.deepEqual(await placesOf(1), ['드래그 A', '드래그 B']);
  assert.deepEqual(await placesOf(2), ['드래그 C', '드래그 D']);

  // 카드 사이마다 얇은 + 자리 (카드 수만큼) · 잡는 손잡이
  assert.equal(await dragPage.$$eval('.day-block[data-day="1"] .itn-slot', (els) => els.length), 2, '카드 사이사이에 + 자리');
  assert.equal(await dragPage.$$eval('.itn-grip', (els) => els.length), 4, '카드마다 순서 손잡이');
  const slotBox = await dragPage.locator('.day-block[data-day="1"] .itn-slot').first().boundingBox();
  assert.ok(slotBox.height >= 28 && slotBox.height <= 32, `+ 자리 터치 높이 ${slotBox.height}px (28~32)`);

  // ⋮⋮ 손잡이 — 기다리지 않고 바로 들리고, 같은 날 안에서 옮긴다
  const gripBox = await dragPage.locator('.day-block[data-day="1"] .itn').nth(0).locator('[data-grip]').boundingBox();
  const cardB = await dragPage.locator('.day-block[data-day="1"] .itn').nth(1).boundingBox();
  await dragPage.mouse.move(gripBox.x + gripBox.width / 2, gripBox.y + gripBox.height / 2);
  await dragPage.mouse.down();
  await dragPage.waitForTimeout(60);
  assert.equal(await dragPage.$$eval('.itn-ghost', (els) => els.length), 1, '손잡이는 바로 들린다');
  await dragPage.mouse.move(gripBox.x + gripBox.width / 2, cardB.y + cardB.height - 4, { steps: 14 });
  await dragPage.waitForTimeout(120);
  assert.equal(await dragPage.$eval('.itn-drop-line', (el) => el.hidden), false, '놓을 자리에 하늘색 선');
  await shot(dragPage, '24-drag-same-day.png');
  await dragPage.mouse.up();
  await dragPage.waitForTimeout(800);
  assert.deepEqual(await placesOf(1), ['드래그 B', '드래그 A'], 'A 를 B 뒤로 옮겼다');
  let serverNow = (await api(`/api/trips/${dragTrip.data.id}`)).data;
  assert.deepEqual(serverNow.itinerary.filter((i) => i.day === 1).map((i) => `${i.order}:${i.place}`), ['0:드래그 B', '1:드래그 A'], '서버에도 자리(order)가 남는다');

  // 롱프레스 전에 손가락이 움직이면 드래그가 아니라 스크롤 — 들리지 않는다
  const cardABox = await dragPage.locator('.day-block[data-day="1"] .itn').nth(1).boundingBox();
  await dragPage.mouse.move(cardABox.x + 80, cardABox.y + 26);
  await dragPage.mouse.down();
  await dragPage.waitForTimeout(60);
  await dragPage.mouse.move(cardABox.x + 80, cardABox.y - 70, { steps: 6 });
  await dragPage.waitForTimeout(350);
  assert.equal(await dragPage.$$eval('.itn-ghost', (els) => els.length), 0, '먼저 움직이면 드래그 없음 (스크롤)');
  await dragPage.mouse.up();
  await dragPage.waitForTimeout(200);
  assert.deepEqual(await placesOf(1), ['드래그 B', '드래그 A'], '그대로');

  // 롱프레스 — 카드를 250ms 가만히 누르고 있으면 들린다. 다른 Day 의 맨 앞으로
  const cardA = await dragPage.locator('.day-block[data-day="1"] .itn').nth(1).boundingBox();
  const cardC = await dragPage.locator('.day-block[data-day="2"] .itn').nth(0).boundingBox();
  await dragPage.mouse.move(cardA.x + 110, cardA.y + 26);
  await dragPage.mouse.down();
  await dragPage.waitForTimeout(380);
  assert.equal(await dragPage.$$eval('.itn-ghost', (els) => els.length), 1, '250ms 롱프레스로 들린다');
  await dragPage.mouse.move(cardA.x + 110, cardC.y + 6, { steps: 16 });
  await dragPage.waitForTimeout(150);
  await shot(dragPage, '25-drag-cross-day.png');
  await dragPage.mouse.up();
  await dragPage.waitForTimeout(900);
  assert.deepEqual(await placesOf(1), ['드래그 B'], 'Day 1 에는 B 만');
  assert.deepEqual(await placesOf(2), ['드래그 A', '드래그 C', '드래그 D'], 'Day 2 맨 앞으로 옮겼다');
  serverNow = (await api(`/api/trips/${dragTrip.data.id}`)).data;
  assert.deepEqual(serverNow.itinerary.filter((i) => i.day === 2).map((i) => i.place), ['드래그 A', '드래그 C', '드래그 D']);
  assert.equal(serverNow.itinerary.find((i) => i.place === '드래그 A').time, '09:00', '시간은 그대로');

  // 다시 열어도 그 순서
  await dragPage.reload({ waitUntil: 'networkidle' });
  await dragPage.waitForSelector('.day-block[data-day="2"] .itn');
  await dragPage.waitForTimeout(500);
  assert.deepEqual(await placesOf(2), ['드래그 A', '드래그 C', '드래그 D'], '다시 열어도 유지');
  assert.deepEqual(await daysOf(), [
    { place: '드래그 B', day: 1 }, { place: '드래그 A', day: 2 }, { place: '드래그 C', day: 2 }, { place: '드래그 D', day: 2 },
  ]);

  // 화면 끝으로 끌면 조금씩 자동 스크롤
  await dragPage.evaluate(() => window.scrollTo(0, 0));
  await dragPage.waitForTimeout(200);
  const lastCard = await dragPage.locator('.day-block[data-day="2"] .itn').nth(1).boundingBox();
  await dragPage.mouse.move(lastCard.x + 120, lastCard.y + 24);
  await dragPage.mouse.down();
  await dragPage.waitForTimeout(380);
  await dragPage.mouse.move(lastCard.x + 120, 838, { steps: 10 });
  const scrollBefore = await dragPage.evaluate(() => window.scrollY);
  await dragPage.waitForTimeout(500);
  const scrollAfter = await dragPage.evaluate(() => window.scrollY);
  assert.ok(scrollAfter > scrollBefore, `화면 끝에서 자동 스크롤 (${scrollBefore} → ${scrollAfter})`);
  await dragPage.mouse.up();
  await dragPage.waitForTimeout(800);

  // 일정 사이 + 를 한 번 누르면 그 자리에 추가
  step('11-4. 일정 사이 + 를 누르면 그 자리에 추가 — 저장하면 두 카드 사이에 들어간다');
  await dragPage.goto(`${base}/t/${dragTrip.data.code}`, { waitUntil: 'networkidle' });
  await dragPage.waitForSelector('.day-block[data-day="2"] .itn');
  await dragPage.waitForTimeout(400);
  const before2 = await placesOf(2);
  const slotIndex = before2.length - 1;
  await dragPage.locator(`.day-block[data-day="2"] .itn-slot[data-index="${slotIndex}"]`).click();
  await dragPage.waitForSelector('#itPlace');
  assert.equal(await dragPage.inputValue('#itDay'), '2', 'Day 2 가 미리 골라져 있다');
  assert.match(await dragPage.textContent('#itPos'), new RegExp(`Day 2 · ${slotIndex}번째 일정 뒤에 추가`));
  await shot(dragPage, '26-add-between-sheet.png');
  await dragPage.fill('#itTime', '23:30');
  await dragPage.fill('#itPlace', '사이에 넣은 일정');
  await dragPage.click('[data-act="save-itinerary"]');
  await dragPage.waitForTimeout(800);
  const expected2 = [...before2];
  expected2.splice(slotIndex, 0, '사이에 넣은 일정');
  assert.deepEqual(await placesOf(2), expected2, '두 카드 사이에 들어간다 (시간 23:30 이어도)');
  await shot(dragPage, '27-plan-after-between.png');
  await dragPage.reload({ waitUntil: 'networkidle' });
  await dragPage.waitForSelector('.day-block[data-day="2"] .itn');
  await dragPage.waitForTimeout(500);
  assert.deepEqual(await placesOf(2), expected2, '다시 열어도 그 자리');

  const finalServer = (await api(`/api/trips/${dragTrip.data.id}`)).data;
  assert.ok(finalServer.itinerary.every((i) => Number.isFinite(Number(i.order))), '서버 일정마다 자리(order)');
  await localCtx.close();

  // ── 12. 콘솔 오류 ────────────────────────────
  step('12. 콘솔 오류 확인');
  // 잠금 테스트에서 일부러 틀린 비밀번호를 넣어 생기는 401 네트워크 로그는 앱 오류가 아니므로 제외
  const realErrors = errors.filter((e) => !/favicon\.ico|Failed to load resource: the server responded with a status of (404|401)|ERR_INTERNET_DISCONNECTED/i.test(e));
  assert.deepEqual(realErrors, [], `콘솔 오류: ${realErrors.join(' | ')}`);

  await browser.close();
  console.log(`\n✅ 모든 UI 테스트 통과 (${steps.length}단계)`);
  console.log(`스크린샷: ${SHOT_DIR}`);
}

run()
  .catch(async (err) => {
    console.error('\n❌ UI 테스트 실패:', err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    try { if (browser) await browser.close(); } catch { /* 이미 닫힘 */ }
    if (server) server.kill();
    if (fxServer) fxServer.close();
  });
