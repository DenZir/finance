/**
 * Выплаты рефоводам VPN: аналитика отдаёт уже сделанные выплаты, «Деньги» их
 * проводят расходом проекта VPN — и половину вместе с комиссией перевода несёт
 * партнёр по проекту. Важно здесь три вещи: рубли расхода — начисленные рубли
 * выплаты, а не «отправлено × курс дня»; провести дважды нельзя; а без импорта
 * оплат VPN нельзя вовсе — иначе расход уменьшил бы долг партнёру без дохода, с
 * которого начислен.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { openDb } from '../src/db/index.js';
import { MICRO, MoneyInputError, pctOf, toRub } from '../src/money.js';
import {
  addAdjustment, addIncome, balances, categoryIdByCode, deleteOperation, listCategories, listOperations, listWallets,
  partnerDebts, partnerSettlement, projectIdByCode,
} from '../src/ledger.js';
import { saveRate } from '../src/rates.js';
import { SESSION_COOKIE, createSession } from '../src/auth.js';
import { createApp } from '../src/server.js';
import { createBot } from '../src/bot/index.js';
import {
  bookReferrerPayout, defaultAt, httpReferrerPayouts, listReferrerPayouts, syncReferrerPayouts, type AnalyticsReferrerPayout,
} from '../src/referrers.js';
import { fakeTelegram, message, plain } from './fakes/telegram.js';

const T = Date.UTC(2026, 10, 14, 15); // 14.11, 18:00 МСК — когда нажали «Выплатить»
const DAY = 86400_000;
const VPN = 'Routa VPN';
const rub = (n: number) => Math.round(n * MICRO);
const usdt = rub;

const payout = (id: number, patch: Partial<AnalyticsReferrerPayout> = {}): AnalyticsReferrerPayout => ({
  id, project: VPN, referrer: 'Иван (@ivan)', paidOn: '2026-11-14', createdAt: new Date(T).toISOString(),
  amountMicro: rub(3000), method: 'usdt', sentAmountMicro: usdt(31.25), sentCurrency: 'USDT', note: '', cancelled: false, ...patch,
});

async function setup(list: AnalyticsReferrerPayout[] = [payout(12)]) {
  const db = openDb(':memory:');
  const wallet = (name: string) => listWallets(db).find((w) => w.name === name)!.id;
  const vpn = projectIdByCode(db, 'vpn')!;
  const sync = (rows: unknown[]) => syncReferrerPayouts(db, { fetchPayouts: async () => rows }, T);
  await sync(list);
  saveRate(db, 'USDT', 97, T);
  return {
    db, wallet, vpn, sync,
    owed: () => partnerDebts(db).find((d) => d.projectId === vpn)!.owed,
    state: (ref: string) => listReferrerPayouts(db, VPN).payouts.find((p) => p.ref === ref)?.state,
    op: (ref: string) => db.prepare("SELECT id, kind, at, project_id AS projectId, category_id AS categoryId, gross_rub AS grossRub, fee_rub AS feeRub, note FROM operations WHERE source = 'referrers' AND source_ref = ?").get(ref) as
      | { id: number; kind: string; at: number; projectId: number; categoryId: number; grossRub: number; feeRub: number; note: string }
      | undefined,
  };
}

/** Отказ с нужным статусом HTTP и текстом. */
const refuses = (fn: () => unknown, status: number, text: RegExp, code?: string) =>
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof MoneyInputError, `ждали отказ владельцу, а получили ${String(err)}`);
    assert.equal(err.status, status);
    assert.match(err.message, text);
    if (code) assert.equal(err.code, code);
    return true;
  });

test('вид расхода «Рефоводы VPN» заведён с кодом и в архив не уходит', () => {
  const db = openDb(':memory:');
  const id = categoryIdByCode(db, 'vpn_referrers');
  assert.ok(id);
  assert.deepEqual(listCategories(db).find((c) => c.id === id), { id, kind: 'expense', name: 'Рефоводы VPN', code: 'vpn_referrers' });
});

test('сверка: новые, обновлённые, отменённые; повтор не даёт дублей; мусор пропускается', async () => {
  const { db, sync } = await setup([]);
  assert.deepEqual(await sync([payout(12), payout(13, { referrer: 'Оля', amountMicro: rub(500), sentAmountMicro: null, sentCurrency: null, method: 'card' })]), { added: 2, changed: 0, skipped: 0 });
  assert.deepEqual(await sync([payout(12), payout(13, { referrer: 'Оля', amountMicro: rub(500), sentAmountMicro: null, sentCurrency: null, method: 'card' })]), { added: 0, changed: 0, skipped: 0 }, 'повтор — ничего нового');
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM referrer_payouts').get() as { n: number }).n, 2);

  const first = listReferrerPayouts(db, VPN);
  assert.equal(first.blocked, null);
  assert.deepEqual(first.payouts.map((p) => [p.ref, p.referrer, p.amount, p.sentAmount, p.sentCurrency, p.state, p.createdAt]), [
    ['12', 'Иван (@ivan)', rub(3000), usdt(31.25), 'USDT', 'pending', T],
    ['13', 'Оля', rub(500), null, null, 'pending', T],
  ]);

  // сумму поправили, вторую отменили, третья — новая; строки без номера, суммы или даты — мимо
  const r = await sync([
    payout(12, { amountMicro: rub(3100), note: 'за октябрь' }),
    payout(13, { referrer: 'Оля', amountMicro: rub(500), sentAmountMicro: null, sentCurrency: null, method: 'card', cancelled: true }),
    payout(14, { referrer: 'Пётр' }),
    { ...payout(15), id: 'x' }, { ...payout(16), amountMicro: 0 }, { ...payout(17), paidOn: '14.11.2026' }, { ...payout(18), createdAt: 'вчера' }, null,
  ]);
  assert.deepEqual(r, { added: 1, changed: 2, skipped: 5 });
  const after = listReferrerPayouts(db, VPN).payouts;
  assert.deepEqual(after.map((p) => [p.ref, p.amount, p.note]), [['12', rub(3100), 'за октябрь'], ['14', rub(3000), '']], 'отменённая до проведения не показывается');
  assert.equal(after.filter((p) => p.state === 'pending').length, 2, 'и в счётчик не идёт');
});

test('время операции: момент нажатия «Выплатить», а выплата задним числом — полдень её дня', () => {
  assert.equal(defaultAt('2026-11-14', T), T);
  // нажали 15.11 в 00:30 МСК, а днём выплаты вписали 14.11
  assert.equal(defaultAt('2026-11-14', Date.UTC(2026, 10, 14, 21, 30)), Date.UTC(2026, 10, 14, 9));
  // 14.11 в 23:30 МСК — ещё тот же день по Москве
  assert.equal(defaultAt('2026-11-14', Date.UTC(2026, 10, 14, 20, 30)), Date.UTC(2026, 10, 14, 20, 30));
});

test('«Провести» с USDT-кошелька при курсе 97: рубли расхода — ровно выплата, партнёр несёт половину', async () => {
  const { db, wallet, vpn, owed, op, state } = await setup([payout(12), payout(13, { referrer: 'Оля', amountMicro: rub(2000), sentAmountMicro: usdt(20) })]);
  const cb = wallet('CryptoBot');
  // доход VPN, с которого начислено: 10 000 ₽ без комиссии → партнёру 5 000
  addIncome(db, { at: T - DAY, walletId: wallet('Platega VPN'), amount: rub(10_000), rate: 1, feePct: 0, projectId: vpn, categoryId: categoryIdByCode(db, 'vpn') });
  const before = owed();
  assert.equal(before, rub(5000));

  const r = bookReferrerPayout(db, { ref: '12', walletId: cb, amount: usdt(31.25), at: T }, VPN, T);
  const o = op('12')!;
  assert.equal(r.opId, o.id);
  assert.deepEqual([o.kind, o.at, o.projectId, o.categoryId, o.grossRub, o.feeRub], ['expense', T, vpn, categoryIdByCode(db, 'vpn_referrers'), rub(3000), 0]);
  assert.equal(o.grossRub, rub(3000), 'не 31,25 × 97 = 3 031,25: начислено рефоводу 3 000 — столько и делится');
  assert.equal(plain(o.note), 'Рефовод Иван (@ivan) · выплата №12 · 31,25 USDT');
  assert.equal(balances(db).get(cb), -usdt(31.25));
  assert.equal(owed(), before - pctOf(rub(3000), 50), 'долг партнёру меньше ровно на половину выплаты');
  assert.equal(state('12'), 'booked');

  // с комиссией перевода 1 USDT: она в том же расходе, по курсу выплаты (2 000 ÷ 20 = 100), и тоже пополам
  bookReferrerPayout(db, { ref: '13', walletId: cb, amount: usdt(20), fee: usdt(1), at: T }, VPN, T);
  const withFee = op('13')!;
  assert.equal(withFee.grossRub, rub(2000) + toRub(usdt(1), 100));
  assert.equal(withFee.grossRub, rub(2100));
  assert.equal(plain(withFee.note), 'Рефовод Оля · выплата №13 · 20 USDT + 1 USDT комиссия');
  assert.equal(balances(db).get(cb), -usdt(31.25) - usdt(21), 'с кошелька — отправленное и комиссия');
  assert.equal(owed(), before - pctOf(rub(3000), 50) - pctOf(rub(2100), 50));

  // удалили операцию — выплата снова ждёт
  deleteOperation(db, withFee.id);
  assert.equal(state('13'), 'pending');
});

test('отказы: нет VPN_PROJECT, чужой проект, второй раз, рублёвый кошелёк с другой суммой, далёкий курс', async () => {
  const { db, wallet, sync, op } = await setup([payout(12), payout(13, { project: 'Другой бот' }), payout(14, { cancelled: true }), payout(15, { amountMicro: rub(1000), method: 'card', sentAmountMicro: null, sentCurrency: null })]);
  const cb = wallet('CryptoBot');
  const card = wallet('Platega');
  const ok = { ref: '12', walletId: cb, amount: usdt(31.25), at: T };

  refuses(() => bookReferrerPayout(db, { ...ok, ref: '99' }, VPN, T), 404, /такой выплаты нет/);
  refuses(() => bookReferrerPayout(db, { ...ok, ref: '14' }, VPN, T), 409, /отменена в аналитике/);
  // пустой VPN_PROJECT: расход без дохода, с которого начислен, увёл бы долг партнёру в минус
  for (const none of [null, undefined, '']) refuses(() => bookReferrerPayout(db, ok, none, T), 409, /Сначала включите импорт оплат VPN \(VPN_PROJECT\)/, 'no_vpn_project');
  assert.equal(listReferrerPayouts(db, null).blocked, 'no_vpn_project');
  refuses(() => bookReferrerPayout(db, { ...ok, ref: '13' }, VPN, T), 409, /по проекту «Другой бот», а импорт VPN настроен на «Routa VPN» — проверьте VPN_PROJECT/);
  assert.equal(listReferrerPayouts(db, VPN).payouts.find((p) => p.ref === '13')!.foreign, true);
  // имя проекта сравнивается без регистра и пробелов по краям
  assert.equal(listReferrerPayouts(db, ' routa vpn ').payouts.find((p) => p.ref === '12')!.foreign, false);

  refuses(() => bookReferrerPayout(db, { ...ok, amount: 0 }, VPN, T), 400, /сколько отправлено/);
  refuses(() => bookReferrerPayout(db, { ...ok, fee: -1 }, VPN, T), 400, /комиссия/);
  refuses(() => bookReferrerPayout(db, { ...ok, walletId: 999 }, VPN, T), 400, /такого кошелька нет/);

  // рублёвый кошелёк: списывается ровно выплата, комиссия — отдельным полем
  refuses(() => bookReferrerPayout(db, { ref: '15', walletId: card, amount: rub(1050), at: T }, VPN, T), 400, /С рублёвого кошелька списывается ровно сумма выплаты/);
  bookReferrerPayout(db, { ref: '15', walletId: card, amount: rub(1000), fee: rub(50), at: T }, VPN, T);
  assert.equal(op('15')!.grossRub, rub(1050));
  assert.equal(balances(db).get(card), -rub(1050));

  // USDT: опечатка в «отправлено» — 3,125 вместо 31,25: курс 960 при известном 97
  refuses(() => bookReferrerPayout(db, { ...ok, amount: usdt(3.125) }, VPN, T), 400, /Курс выплаты 960 ₽ за USDT далёк от текущего 97 ₽ — проверьте «отправлено»/, 'rate_far');
  assert.equal(op('12'), undefined, 'ничего не записано');
  // владелец подтвердил, что так и отправлено, — проводится как вписано
  bookReferrerPayout(db, { ...ok, amount: usdt(3.125), confirmRate: true }, VPN, T);
  assert.equal(op('12')!.grossRub, rub(3000));
  assert.equal(balances(db).get(cb), -usdt(3.125));

  // второй раз — нельзя, и отмена в аналитике этого не меняет
  refuses(() => bookReferrerPayout(db, ok, VPN, T), 409, /Уже проведена/);
  await sync([payout(12, { cancelled: true })]);
  refuses(() => bookReferrerPayout(db, ok, VPN, T), 409, /отменена в аналитике/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM operations WHERE source = 'referrers' AND source_ref = '12'").pluck().get(), 1);
});

test('курс в пределах 20 % от известного и валюта без курса в базе — без переспроса', async () => {
  const { db, wallet, op } = await setup([payout(12), payout(13)]);
  bookReferrerPayout(db, { ref: '12', walletId: wallet('CryptoBot'), amount: usdt(37.5), at: T }, VPN, T); // курс 80 при 97
  assert.equal(op('12')!.grossRub, rub(3000));
  // у доллара курса в базе нет: сверять не с чем, в сеть ради проверки не ходим
  bookReferrerPayout(db, { ref: '13', walletId: wallet('Lolzteam VPN'), amount: usdt(30), at: T }, VPN, T);
  assert.equal(op('13')!.grossRub, rub(3000));
});

/**
 * Перевод рефоводу был 14.11, а «Остаток» кошелька владелец вписал 15.11 — уже
 * без этих денег. Проведённая временем перевода выплата не должна списаться
 * второй раз: вписанный остаток — правда на свой момент. Отказ «раньше Остатка»
 * заставил бы поставить время позже — и на кошельке стало бы 37,50 вместо 68,75.
 */
test('выплата раньше «Остатка» проводится: остаток кошелька не сдвигается, партнёр несёт половину', async () => {
  const { db, wallet, vpn, owed } = await setup();
  const cb = wallet('CryptoBot');
  addIncome(db, { at: T - DAY, walletId: wallet('Platega VPN'), amount: rub(10_000), rate: 1, feePct: 0, projectId: vpn });
  addAdjustment(db, { at: T - 2 * DAY, walletId: cb, balance: usdt(100), rate: 97 });
  addAdjustment(db, { at: T + DAY, walletId: cb, balance: usdt(68.75), rate: 97 });
  const before = owed();
  assert.equal(listReferrerPayouts(db, VPN).adjustAt[cb], T + DAY, 'форма знает время последнего «Остатка» и предупреждает');

  bookReferrerPayout(db, { ref: '12', walletId: cb, amount: usdt(31.25), at: T }, VPN, T + 2 * DAY);
  assert.equal(balances(db).get(cb), usdt(68.75), 'на момент «Остатка» — ровно вписанное');
  assert.equal(owed(), before - pctOf(rub(3000), 50));
  const adj = listOperations(db, T + DAY - 1, T + DAY + 1).find((o) => o.kind === 'adjust')!;
  assert.equal(adj.entries[0]!.amount, 0, 'поправка сошлась: 100 − 31,25 = 68,75');
});

test('отменённая после проведения — расхождение; удалили операцию — выплаты больше нет', async () => {
  const { db, wallet, sync, state, op, owed } = await setup();
  bookReferrerPayout(db, { ref: '12', walletId: wallet('CryptoBot'), amount: usdt(31.25), at: T }, VPN, T);
  await sync([payout(12, { cancelled: true })]);
  assert.equal(state('12'), 'diverged');
  const row = listReferrerPayouts(db, VPN).payouts[0]!;
  assert.deepEqual([row.opId, row.opRub, row.opAt], [op('12')!.id, rub(3000), T]);
  assert.equal(owed(), -pctOf(rub(3000), 50), 'сама сверка операцию не трогает');
  deleteOperation(db, row.opId!);
  assert.deepEqual(listReferrerPayouts(db, VPN).payouts, []);
  assert.equal(owed(), 0);
});

test('расчёт с партнёром: «в т.ч. рефоводам» по месяцам и операции выплат; долг считается как раньше', async () => {
  const { db, wallet, vpn } = await setup([payout(12), payout(13, { paidOn: '2026-12-02', amountMicro: rub(1000), sentAmountMicro: usdt(10) })]);
  const cb = wallet('CryptoBot');
  addIncome(db, { at: T - DAY, walletId: wallet('Platega VPN'), amount: rub(10_000), rate: 1, feePct: 0, projectId: vpn });
  bookReferrerPayout(db, { ref: '12', walletId: cb, amount: usdt(31.25), fee: usdt(1), at: T }, VPN, T);
  bookReferrerPayout(db, { ref: '13', walletId: cb, amount: usdt(10), at: Date.UTC(2026, 11, 2, 9) }, VPN, T);

  const s = partnerSettlement(db, vpn);
  assert.deepEqual(s.months.map((m) => [m.month, m.expenseOwner, m.referrers, m.owed]), [
    ['2026-11', rub(3096), rub(3096), rub(5000) - rub(1548)],
    ['2026-12', rub(1000), rub(1000), rub(5000) - rub(1548) - rub(500)],
  ]);
  assert.equal(s.referrers, rub(4096));
  assert.equal(s.owed, rub(5000) - pctOf(rub(4096), 50), 'owedFrom не изменился: выплаты рефоводам — расходы владельца');
  assert.deepEqual((s.ops as { source: string; kind: string; grossRub: number; walletId: number }[]).map((o) => [o.source, o.kind, o.grossRub, o.walletId]), [
    ['referrers', 'expense', rub(1000), cb],
    ['referrers', 'expense', rub(3096), cb],
  ]);
});

test('через API: список, «Провести», переспрос курса, 409 — и без VPN_PROJECT в настройках', async () => {
  const { db, wallet } = await setup([payout(12), payout(13)]);
  const run = async (vpnProject: string | null | undefined, fn: (call: (path: string, body?: unknown) => Promise<Response>) => Promise<void>) => {
    const config = { botToken: '1:x', botUsername: 'fin_test_bot', ownerIds: ['777'] };
    const app = createApp({ db, config: vpnProject === undefined ? config : { ...config, vpnProject }, fetchRate: async () => null, now: () => T });
    const srv = app.listen(0);
    const cookie = `${SESSION_COOKIE}=${createSession(db, '777', T)}`;
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    try {
      await fn((path, body) => fetch(url + path, body === undefined ? { headers: { cookie } } : { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) }));
    } finally {
      srv.close();
    }
  };
  const cb = wallet('CryptoBot');

  // тесты и старые сборки строят приложение без vpnProject — проводить нельзя, список говорит почему
  await run(undefined, async (call) => {
    assert.equal((await (await call('/api/vpn/referrer-payouts')).json()).blocked, 'no_vpn_project');
    const r = await call('/api/vpn/referrer-payouts/book', { ref: '12', walletId: cb, amount: '31,25', at: T });
    assert.equal(r.status, 409);
    assert.equal((await r.json()).code, 'no_vpn_project');
  });

  await run(VPN, async (call) => {
    const list = await (await call('/api/vpn/referrer-payouts')).json();
    assert.equal(list.blocked, null);
    assert.deepEqual(list.payouts.map((p: { ref: string; state: string; at: number }) => [p.ref, p.state, p.at]), [['12', 'pending', T], ['13', 'pending', T]]);

    const far = await call('/api/vpn/referrer-payouts/book', { ref: '12', walletId: cb, amount: '3,125', fee: '', at: T });
    assert.equal(far.status, 400);
    assert.equal((await far.json()).code, 'rate_far');
    const ok = await call('/api/vpn/referrer-payouts/book', { ref: '12', walletId: cb, amount: '31,25', fee: '1', at: T });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).grossRub, rub(3096));
    const again = await call('/api/vpn/referrer-payouts/book', { ref: '12', walletId: cb, amount: '31,25', at: T });
    assert.equal(again.status, 409);
    assert.match((await again.json()).error, /Уже проведена/);
    assert.equal((await call('/api/vpn/referrer-payouts/book', { ref: '404', walletId: cb, amount: '1', at: T })).status, 404);
    assert.equal((await call('/api/vpn/referrer-payouts/book', { ref: '13', walletId: cb, amount: 'много', at: T })).status, 400);
  });
});

test('аналитика без фида (404) и ответ не той формы — ошибка сверки, а не пустой список', async () => {
  const real = globalThis.fetch;
  const answers: Response[] = [new Response('Not found', { status: 404 }), Response.json({ deals: [] }), Response.json({ payouts: [payout(12)] })];
  const seen: { url: string; key: string | null }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    seen.push({ url: String(url), key: new Headers(init?.headers).get('x-api-key') });
    return answers.shift()!;
  }) as typeof fetch;
  try {
    const pull = httpReferrerPayouts('http://analytics.test', 'k'.repeat(32));
    await assert.rejects(pull(), /ответил 404 — эта сборка аналитики ещё не отдаёт выплаты рефоводам/);
    await assert.rejects(pull(), /без списка выплат/);
    assert.deepEqual(await pull(), [payout(12)]);
    assert.deepEqual(seen[0], { url: 'http://analytics.test/api/finance/referral-payouts', key: 'k'.repeat(32) });
  } finally {
    globalThis.fetch = real;
  }
});

test('бот: «рефоводу Иван 4230» — подсказка без черновика; «партнёру 3000» — по-прежнему выплата партнёру по проекту', async () => {
  const db = openDb(':memory:');
  const tg = fakeTelegram();
  const OWNER = 777000;
  const bot = createBot({ db, api: tg.api, ownerIds: [String(OWNER)], fetchRate: async () => 97, now: () => T });
  const last = () => tg.calls.filter((c) => c.method === 'sendMessage').at(-1)!;

  await bot.handleUpdate(message(OWNER, 'рефоводу Иван 4230'));
  assert.equal(plain(last().params.text), 'Выплаты рефоводам оформляются кнопкой «Выплатить» в аналитике, а здесь проводятся на экране «VPN — разобрать».');
  assert.equal(last().params.reply_markup, undefined, 'кнопок «Записать» нет — черновика не было');
  await bot.handleUpdate(message(OWNER, 'Выплата РЕФОВОДАМ 31,25 usdt'));
  assert.match(plain(last().params.text), /^Выплаты рефоводам оформляются/);
  assert.equal(listOperations(db, 0, T + DAY).length, 0);

  await bot.handleUpdate(message(OWNER, 'партнёру 3000'));
  assert.match(plain(last().params.text), /^Выплата партнёру · 3 000 ₽/);
  assert.ok(last().params.reply_markup, 'это черновик с кнопками');
});
