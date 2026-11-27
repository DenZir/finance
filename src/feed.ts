/**
 * Выдача для tg-analytics: оплачены ли её сделки рекламы (владелец, 2026-11-27).
 *
 * Аналитика ставит сделке «Под оплату», а пришли ли деньги, знают только здесь.
 * Чтобы она видела это в карточке сделки и считала «Нам должны / Мы должны»,
 * она сама забирает этот снимок раз в 5 минут по своему ключу
 * (ANALYTICS_FEED_KEY). Снимок, а не события: оплата здесь вычисляется (части,
 * аванс человека, прощённый остаток), и удалённая операция в следующем снимке
 * сама возвращает сделку в «Ждём оплату».
 *
 * Наружу — только сделки аналитики и их остатки. Кошельки, балансы, люди и их
 * авансы сюда не попадают: «Деньги» изолированы нарочно.
 */
import crypto from 'node:crypto';
import type { Db } from './db/index.js';
import { adDebts, listDeals } from './ads.js';

export interface FeedDeal {
  /** buy:12 / sale:5 — номер сделки в аналитике */
  ref: string;
  /** paid — оплачена целиком (в том числе авансом или прощённым остатком); waiting — ждём оплату */
  state: 'paid' | 'waiting';
  /** ₽-микро, сумма сделки; null — ещё не известна (CPM ждёт просмотров) */
  amount: number | null;
  /** ₽-микро, сколько ещё ждём; у оплаченной — 0 */
  remaining: number;
}

export interface AdPaymentsFeed {
  /** когда снят, UTC мс */
  at: number;
  /**
   * Только оплаченные и ждущие оплаты. Неразобранных и бартера здесь нет: у
   * них в аналитике оплата не показывается. Отменённая без денег — не долг, её
   * тоже нет; отменённая, за которую деньги всё же пришли, — «оплачена».
   */
  deals: FeedDeal[];
  /** те же цифры, что на плашках «Нам должны» и «Мы должны» здесь (adDebts), ₽-микро */
  owedToUs: number;
  weOwe: number;
  owedToUsCount: number;
  weOweCount: number;
  /** ждут оплаты, но сумма ещё не известна — в суммы выше не входят */
  unknown: number;
}

export function adPaymentsFeed(db: Db, now = Date.now()): AdPaymentsFeed {
  const deals: FeedDeal[] = [];
  for (const d of listDeals(db)) {
    if (d.state === 'paid') deals.push({ ref: d.ref, state: 'paid', amount: d.amount, remaining: 0 });
    else if (d.state === 'waiting' && !d.cancelled) deals.push({ ref: d.ref, state: 'waiting', amount: d.amount, remaining: d.remaining });
  }
  const t = adDebts(db);
  return { at: now, deals, owedToUs: t.owedToUs, weOwe: t.weOwe, owedToUsCount: t.owedToUsCount, weOweCount: t.weOweCount, unknown: t.unknown };
}

/** Ключ из заголовка против настроенного — за постоянное время, через хэши одной длины. */
export function feedKeyOk(given: unknown, expected: string): boolean {
  if (typeof given !== 'string' || !given) return false;
  const h = (s: string) => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(h(given), h(expected));
}
