/**
 * Выдача для tg-analytics (GET /feed/ad-payments): аналитика по ней показывает
 * в карточке сделки «Оплачено» / «Частично» / «Ждём оплату» и считает «Нам
 * должны / Мы должны» в своём разделе «Реклама». Важно, чтобы:
 * - пускал только свой ключ, а без настроенного ключа выдачи не было вовсе;
 * - части оплаты и прощённый остаток читались так же, как на странице «Денег»
 *   (прощённый — «оплачена», решение владельца 2026-11-27);
 * - удалённая оплата в следующем снимке возвращала сделку в «Ждём оплату»;
 * - суммы совпадали с плашками «Денег» (adDebts), а не считались заново;
 * - наружу не уходили кошельки, балансы и люди — «Деньги» изолированы нарочно.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { openDb } from '../src/db/index.js';
import { MICRO } from '../src/money.js';
import { deletePayment, listWallets } from '../src/ledger.js';
import { closeDebt } from '../src/debts.js';
import { adDebts, payDeal, syncDeals, type AnalyticsDeal } from '../src/ads.js';
import { adPaymentsFeed } from '../src/feed.js';
import { createApp } from '../src/server.js';

const T = Date.UTC(2026, 10, 27, 9);
const SINCE = Date.UTC(2026, 9, 1) - 3 * 3600_000;
const KEY = 'k'.repeat(40);
const rub = (n: number) => Math.round(n * MICRO);
const deal = (ref: string, over: Partial<AnalyticsDeal> = {}): AnalyticsDeal => ({
  ref, kind: ref.startsWith('buy') ? 'buy' : 'sale', date: '2026-11-05', slot: 'evening', buyKind: 'post',
  status: 'done', amount: 1000, contact: 'Иван (@ivan)', channels: ['SATAN GAMES'], payMode: 'paid', ...over,
});

test('выдача оплат для аналитики: ключ, части, прощённый остаток, удалённая оплата, суммы как в «Деньгах»', async () => {
  const db = openDb(':memory:');
  const rubWallet = listWallets(db).find((w) => w.currency === 'RUB')!.id;
  await syncDeals(db, {
    fetchDeals: async () => [
      deal('sale:1', { amount: 5000 }),
      deal('sale:2', { amount: 3000 }),
      deal('buy:3', { amount: 2000 }),
      deal('sale:4', { amount: 1000 }),
      deal('sale:5', { amount: null, buyKind: 'cpm' }), // CPM: сумма ещё не известна
      deal('buy:6', { payMode: 'barter' }),
      deal('sale:7', { payMode: null }), // старая, не разобрана
      deal('sale:8', { status: 'cancel' }), // отменена, денег не было
    ],
    since: SINCE,
  }, T);

  const pay = (ref: string, amount: number) => payDeal(db, ref, { walletId: rubWallet, amount: rub(amount), rate: 1, at: T }, T);
  const first = pay('sale:1', 5000);
  pay('sale:2', 1000); // частично: 1 000 из 3 000
  pay('sale:4', 600);
  closeDebt(db, 'sale:4', true, T); // остаток прощён

  const feed = adPaymentsFeed(db, T);
  const by = new Map(feed.deals.map((d) => [d.ref, d]));
  assert.deepEqual(by.get('sale:1'), { ref: 'sale:1', state: 'paid', amount: rub(5000), remaining: 0 });
  assert.deepEqual(by.get('sale:2'), { ref: 'sale:2', state: 'waiting', amount: rub(3000), remaining: rub(2000) }, 'частично — ждём остаток');
  assert.deepEqual(by.get('buy:3'), { ref: 'buy:3', state: 'waiting', amount: rub(2000), remaining: rub(2000) });
  assert.equal(by.get('sale:4')?.state, 'paid', 'прощённый остаток — «Оплачено»');
  assert.deepEqual(by.get('sale:5'), { ref: 'sale:5', state: 'waiting', amount: null, remaining: 0 }, 'CPM без суммы — ждём, сумма неизвестна');
  for (const ref of ['buy:6', 'sale:7', 'sale:8']) assert.ok(!by.has(ref), `${ref}: бартер, неразобранная и отменённая без денег — не в выдаче`);

  const d = adDebts(db);
  assert.equal(feed.owedToUs, d.owedToUs, 'суммы — те же, что на плашках «Денег»');
  assert.equal(feed.owedToUs, rub(2000));
  assert.equal(feed.weOwe, rub(2000));
  assert.equal(feed.unknown, 1);
  assert.equal(feed.at, T);

  // удалили оплату — в следующем снимке сделка снова ждёт
  assert.ok(first.paymentId);
  deletePayment(db, first.paymentId);
  assert.deepEqual(adPaymentsFeed(db, T).deals.find((x) => x.ref === 'sale:1'), { ref: 'sale:1', state: 'waiting', amount: rub(5000), remaining: rub(5000) });

  // HTTP: ключ, и ничего лишнего наружу
  const serve = async (feedKey: string | null) => {
    const app = createApp({ db, config: { botToken: '1:x', botUsername: 'fin_test_bot', ownerIds: ['1'], feedKey }, fetchRate: async () => null, now: () => T });
    const srv = app.listen(0);
    return { srv, url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/feed/ad-payments` };
  };
  const on = await serve(KEY);
  try {
    assert.equal((await fetch(on.url)).status, 401, 'без ключа — нет');
    assert.equal((await fetch(on.url, { headers: { 'x-api-key': 'z'.repeat(40) } })).status, 401, 'чужой ключ — нет');
    const res = await fetch(on.url, { headers: { 'x-api-key': KEY } });
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), ['at', 'deals', 'owedToUs', 'owedToUsCount', 'unknown', 'weOwe', 'weOweCount']);
    for (const x of body.deals as Record<string, unknown>[]) assert.deepEqual(Object.keys(x).sort(), ['amount', 'ref', 'remaining', 'state']);
    // ключ не открывает API владельца
    assert.equal((await fetch(on.url.replace('/feed/ad-payments', '/api/state'), { headers: { 'x-api-key': KEY } })).status, 401);
  } finally {
    on.srv.close();
  }
  const off = await serve(null);
  try {
    assert.equal((await fetch(off.url, { headers: { 'x-api-key': KEY } })).status, 404, 'ключ не настроен — выдачи нет');
  } finally {
    off.srv.close();
  }
});
