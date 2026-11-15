/**
 * Выплаты рефоводам VPN из tg-analytics (GET /api/finance/referral-payouts).
 *
 * Рефовод приводит людей в VPN-бот и получает долю их оплат. Начисления и
 * кнопка «Выплатить» живут в аналитике; сюда выплата приходит уже сделанной, и
 * владелец её проводит: с какого кошелька ушло, сколько отправлено и какая была
 * комиссия перевода. «Провести» — расход «Рефоводы VPN» проекта VPN: половину
 * вместе с комиссией несёт партнёр по проекту (ledger.ts, owedFrom).
 *
 * Операция помнит выплату (source 'referrers', source_ref — её номер): удалить
 * операцию — выплата снова ждёт. Выплату, отменённую в аналитике после
 * проведения, сама сверка не трогает — показывает расхождение, а операцию
 * удаляет владелец: деньги с кошелька уже ушли, и что с ними, решать ему.
 */
import type { Db } from './db/index.js';
import { MICRO, MoneyInputError, toRub } from './money.js';
import { addExpense, categoryIdByCode, getWallet, projectIdByCode } from './ledger.js';
import { storedRate } from './rates.js';
import { amount as fmtAmount, num } from './bot/text.js';

export const SOURCE = 'referrers';

/** Выплата, как её отдаёт аналитика. Суммы — в микро: рубли и валюта отправки. */
export interface AnalyticsReferrerPayout {
  id: number;
  /** имя проекта рефовода — то же, что VPN_PROJECT */
  project: string;
  /** «Иван (@ivan)» */
  referrer: string;
  /** ГГГГ-ММ-ДД */
  paidOn: string;
  /** ISO: когда нажали «Выплатить» */
  createdAt: string;
  amountMicro: number;
  method: string;
  sentAmountMicro: number | null;
  sentCurrency: string | null;
  note: string;
  cancelled: boolean;
}

export type FetchReferrerPayouts = () => Promise<unknown[]>;

export function httpReferrerPayouts(url: string, key: string): FetchReferrerPayouts {
  return async () => {
    const res = await fetch(`${url}/api/finance/referral-payouts`, {
      headers: { 'x-api-key': key },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`tg-analytics ответил ${res.status}${res.status === 404 ? ' — эта сборка аналитики ещё не отдаёт выплаты рефоводам' : ''}`);
    const body = (await res.json()) as { payouts?: unknown };
    if (!Array.isArray(body.payouts)) throw new Error('tg-analytics ответил без списка выплат');
    return body.payouts;
  };
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY = /^[A-Z]{2,6}$/;
const micro = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

interface Clean {
  ref: string;
  project: string;
  referrer: string;
  paidOn: string;
  createdAt: string;
  amount: number;
  method: string;
  sentAmount: number | null;
  sentCurrency: string | null;
  note: string;
  cancelled: number;
}

/**
 * Строка фида → строка таблицы; null — непонятная (нет номера, суммы, даты).
 * Такую пропускаем, а не роняем сверку: остальные выплаты от неё не зависят.
 * «Отправлено» — необязательное: пришло не в том виде — выплата остаётся, а
 * поле в форме владелец заполнит сам.
 */
function clean(raw: unknown): Clean | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Partial<Record<keyof AnalyticsReferrerPayout, unknown>>;
  if (typeof p.id !== 'number' || !Number.isSafeInteger(p.id) || p.id <= 0) return null;
  const project = text(p.project, 200);
  if (!project || !micro(p.amountMicro)) return null;
  if (typeof p.paidOn !== 'string' || !DATE.test(p.paidOn) || !Number.isFinite(Date.parse(`${p.paidOn}T00:00:00Z`))) return null;
  if (typeof p.createdAt !== 'string' || !Number.isFinite(Date.parse(p.createdAt))) return null;
  const currency = typeof p.sentCurrency === 'string' ? p.sentCurrency.trim().toUpperCase() : '';
  const sent = micro(p.sentAmountMicro) && CURRENCY.test(currency);
  return {
    ref: String(p.id),
    project,
    referrer: text(p.referrer, 200) || `рефовод №${p.id}`,
    paidOn: p.paidOn,
    createdAt: new Date(Date.parse(p.createdAt)).toISOString(),
    amount: p.amountMicro,
    method: text(p.method, 40),
    sentAmount: sent ? (p.sentAmountMicro as number) : null,
    sentCurrency: sent ? currency : null,
    note: text(p.note, 500),
    cancelled: p.cancelled === true || p.cancelled === 1 ? 1 : 0,
  };
}

const FIELDS = ['project', 'referrer', 'paidOn', 'createdAt', 'amount', 'method', 'sentAmount', 'sentCurrency', 'note', 'cancelled'] as const;

/**
 * Сверка с аналитикой: новые выплаты добавляются, известные получают свежие
 * поля — в том числе отмену. Фид отдаёт все выплаты целиком, поэтому курсора
 * нет, а повтор ничего не задваивает (ключ — номер выплаты).
 */
export async function syncReferrerPayouts(
  db: Db,
  deps: { fetchPayouts: FetchReferrerPayouts },
  now = Date.now()
): Promise<{ added: number; changed: number; skipped: number }> {
  const payouts = await deps.fetchPayouts();
  const known = new Map(
    (db
      .prepare(
        `SELECT ref, project, referrer, paid_on AS paidOn, created_at AS createdAt, amount, method,
                sent_amount AS sentAmount, sent_currency AS sentCurrency, note, cancelled FROM referrer_payouts`
      )
      .all() as Clean[]).map((r) => [r.ref, r])
  );
  const upsert = db.prepare(
    `INSERT INTO referrer_payouts (ref, project, referrer, paid_on, created_at, amount, method, sent_amount, sent_currency, note, cancelled, synced_at)
     VALUES (@ref, @project, @referrer, @paidOn, @createdAt, @amount, @method, @sentAmount, @sentCurrency, @note, @cancelled, @now)
     ON CONFLICT(ref) DO UPDATE SET project = excluded.project, referrer = excluded.referrer, paid_on = excluded.paid_on,
       created_at = excluded.created_at, amount = excluded.amount, method = excluded.method, sent_amount = excluded.sent_amount,
       sent_currency = excluded.sent_currency, note = excluded.note, cancelled = excluded.cancelled, synced_at = excluded.synced_at`
  );
  let added = 0;
  let changed = 0;
  let skipped = 0;
  db.transaction(() => {
    for (const raw of payouts) {
      const p = clean(raw);
      if (!p) {
        skipped++;
        continue;
      }
      const old = known.get(p.ref);
      if (!old) added++;
      else if (FIELDS.some((f) => old[f] !== p[f])) changed++;
      // одна выплата дважды в одном ответе — вторая уже не «новая»
      known.set(p.ref, p);
      upsert.run({ ...p, now });
    }
  })();
  return { added, changed, skipped };
}

/**
 * pending — ждёт «Провести»; booked — проведена; diverged — проведена, а в
 * аналитике её потом отменили: операцию удаляет владелец.
 */
export type PayoutState = 'pending' | 'booked' | 'diverged';

export interface ReferrerPayout {
  ref: string;
  project: string;
  referrer: string;
  paidOn: string;
  /** когда нажали «Выплатить», UTC мс */
  createdAt: number;
  /** время операции по умолчанию для формы (defaultAt) */
  at: number;
  /** ₽-микро */
  amount: number;
  method: string;
  sentAmount: number | null;
  sentCurrency: string | null;
  note: string;
  state: PayoutState;
  /** проект выплаты — не тот, на который настроен импорт VPN: «Провести» откажет */
  foreign: boolean;
  /** проведённая операция: её номер, время и рубли вместе с комиссией перевода */
  opId: number | null;
  opAt: number | null;
  opRub: number | null;
}

const MSK = 3 * 3600_000;
const mskDate = (ms: number) => new Date(ms + MSK).toISOString().slice(0, 10);

/**
 * Время операции по умолчанию: «Выплатить» в аналитике жмут сразу после
 * перевода, так что момент нажатия и есть момент перевода — если день тот же,
 * что вписан днём выплаты. Выплату, внесённую задним числом, — на полдень её
 * дня. День — по Москве, как всё в «Деньгах». Владелец может поправить.
 */
export function defaultAt(paidOn: string, createdAt: number): number {
  return mskDate(createdAt) === paidOn ? createdAt : Date.parse(`${paidOn}T12:00:00Z`) - MSK;
}

const sameProject = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Сколько проведённых отдавать странице: они нужны, чтобы свериться, а не листать историю. */
const BOOKED_SHOWN = 50;

/**
 * Выплаты для экрана «VPN — разобрать»: сначала те, что ждут действия (не
 * проведены или расходятся), затем последние проведённые. Отменённая в
 * аналитике до проведения сюда не попадает вовсе — делать с ней нечего.
 *
 * blocked — проводить нельзя, пока не включён импорт оплат VPN (VPN_PROJECT):
 * расход без дохода, с которого он начислен, увёл бы расчёт с партнёром в минус.
 *
 * adjustAt — время последнего «Остатка» каждого кошелька: форма предупреждает,
 * если перевод раньше него (отказа нет, см. bookReferrerPayout).
 */
export function listReferrerPayouts(
  db: Db,
  vpnProject: string | null | undefined
): { blocked: 'no_vpn_project' | null; payouts: ReferrerPayout[]; adjustAt: Record<number, number> } {
  const rows = db
    .prepare(
      `SELECT r.ref, r.project, r.referrer, r.paid_on AS paidOn, r.created_at AS createdAt, r.amount, r.method,
              r.sent_amount AS sentAmount, r.sent_currency AS sentCurrency, r.note, r.cancelled,
              o.id AS opId, o.at AS opAt, o.gross_rub AS opRub
       FROM referrer_payouts r
       LEFT JOIN operations o ON o.source = '${SOURCE}' AND o.source_ref = r.ref
       WHERE NOT (r.cancelled = 1 AND o.id IS NULL)
       ORDER BY r.paid_on, CAST(r.ref AS INTEGER)`
    )
    .all() as (Omit<ReferrerPayout, 'createdAt' | 'at' | 'state' | 'foreign'> & { createdAt: string; cancelled: number })[];
  const all = rows.map(({ cancelled, ...r }): ReferrerPayout => {
    const createdAt = Date.parse(r.createdAt);
    return {
      ...r,
      createdAt,
      at: defaultAt(r.paidOn, createdAt),
      state: r.opId === null ? 'pending' : cancelled ? 'diverged' : 'booked',
      foreign: !!vpnProject && !sameProject(r.project, vpnProject),
    };
  });
  const adjusts = db
    .prepare(
      `SELECT e.wallet_id AS walletId, MAX(o.at) AS at FROM operations o JOIN entries e ON e.op_id = o.id
       WHERE o.kind = 'adjust' GROUP BY e.wallet_id`
    )
    .all() as { walletId: number; at: number }[];
  return {
    blocked: vpnProject ? null : 'no_vpn_project',
    payouts: [...all.filter((p) => p.state !== 'booked'), ...all.filter((p) => p.state === 'booked').reverse().slice(0, BOOKED_SHOWN)],
    adjustAt: Object.fromEntries(adjusts.map((a) => [a.walletId, a.at])),
  };
}

/** Насколько курс выплаты может отличаться от последнего известного, прежде чем форма переспросит. */
const RATE_TOLERANCE = 0.2;
/** Курс для сообщения: «96,5», «0,31». */
const fmtRate = (rate: number) => num(Math.round(rate * MICRO), rate < 1 ? 4 : 2);

/**
 * «Провести»: расход «Рефоводы VPN» проекта VPN с кошелька.
 *
 * amount — сколько отправлено рефоводу, fee — комиссия перевода, оба в валюте
 * кошелька. Рубли расхода — начисленные рубли выплаты плюс комиссия по курсу
 * этой же выплаты (её рубли ÷ отправленное), а не по курсу дня: сколько
 * начислено рефоводу в аналитике, ровно столько и делится с партнёром.
 *
 * Отказа «раньше Остатка» нет, хотя перевод обычно раньше вписанного позже
 * остатка: остаток — правда на свой момент, и поправка поглощает всё, что было
 * до него (ledger.ts, recomputeAdjustments). Заставь мы сдвинуть время за
 * «Остаток», выплата списалась бы второй раз: было 100 USDT, 14.11 отправлено
 * 31,25, 15.11 вписан «Остаток» 68,75, «Провести» временем 16.11 — на кошельке
 * 37,50 вместо 68,75. Форма о таком времени только предупреждает.
 */
export function bookReferrerPayout(
  db: Db,
  input: { ref: string; walletId: number; amount: number; fee?: number; at: number; confirmRate?: boolean },
  vpnProject: string | null | undefined,
  now = Date.now()
): { opId: number; grossRub: number } {
  const p = db
    .prepare(
      `SELECT ref, project, referrer, amount, cancelled FROM referrer_payouts WHERE ref = ?`
    )
    .get(String(input.ref)) as { ref: string; project: string; referrer: string; amount: number; cancelled: number } | undefined;
  if (!p) throw new MoneyInputError('такой выплаты нет', undefined, 404);
  if (p.cancelled) throw new MoneyInputError('Выплата отменена в аналитике', undefined, 409);
  if (!vpnProject) {
    throw new MoneyInputError(
      'Сначала включите импорт оплат VPN (VPN_PROJECT) — иначе выплата уменьшит долг совладельцу без дохода, с которого начислена',
      'no_vpn_project',
      409
    );
  }
  if (!sameProject(p.project, vpnProject)) {
    throw new MoneyInputError(`Выплата по проекту «${p.project}», а импорт VPN настроен на «${vpnProject}» — проверьте VPN_PROJECT`, undefined, 409);
  }
  const booked = () => !!db.prepare('SELECT 1 FROM operations WHERE source = ? AND source_ref = ?').get(SOURCE, p.ref);
  if (booked()) throw new MoneyInputError('Уже проведена', undefined, 409);

  const wallet = getWallet(db, input.walletId);
  if (wallet.archived) throw new MoneyInputError(`кошелёк «${wallet.name}» в архиве`);
  const fee = input.fee ?? 0;
  if (!Number.isSafeInteger(input.amount) || input.amount <= 0) throw new MoneyInputError('впишите, сколько отправлено рефоводу');
  if (!Number.isSafeInteger(fee) || fee < 0) throw new MoneyInputError('комиссия перевода — ноль или больше');
  if (!Number.isFinite(input.at) || input.at <= 0) throw new MoneyInputError('нужно время перевода');

  if (wallet.currency === 'RUB') {
    if (input.amount !== p.amount) throw new MoneyInputError('С рублёвого кошелька списывается ровно сумма выплаты, комиссия — отдельным полем');
  } else if (!input.confirmRate) {
    // Опечатка в «отправлено» (3,125 вместо 31,25) увела бы с кошелька не те деньги,
    // а рубли расхода остались бы верными — в отчёте её не видно. Курса в базе
    // нет — сверять не с чем; в сеть ради проверки не ходим.
    const known = storedRate(db, wallet.currency);
    const rate = p.amount / input.amount;
    if (known && Math.abs(rate / known.rub - 1) > RATE_TOLERANCE) {
      throw new MoneyInputError(
        `Курс выплаты ${fmtRate(rate)} ₽ за ${wallet.currency} далёк от текущего ${fmtRate(known.rub)} ₽ — проверьте «отправлено»`,
        'rate_far'
      );
    }
  }

  const categoryId = categoryIdByCode(db, 'vpn_referrers');
  const projectId = projectIdByCode(db, 'vpn');
  // без проекта расход не поделился бы с партнёром, без вида — потерялся бы в «Итогах»
  if (categoryId === null || projectId === null) throw new MoneyInputError('в учёте нет проекта VPN или вида «Рефоводы VPN»', undefined, 409);

  const rate = p.amount / input.amount;
  const grossRub = p.amount + (fee ? toRub(fee, rate) : 0);
  const sent = `${fmtAmount(input.amount, wallet.currency)}${fee ? ` + ${fmtAmount(fee, wallet.currency)} комиссия` : ''}`;
  try {
    const opId = addExpense(db, {
      walletId: wallet.id,
      amount: input.amount + fee,
      rate,
      grossRub,
      categoryId,
      projectId,
      note: `Рефовод ${p.referrer} · выплата №${p.ref} · ${sent}`,
      source: SOURCE,
      sourceRef: p.ref,
      at: input.at,
    }, now);
    return { opId, grossRub };
  } catch (err) {
    // UNIQUE(source, source_ref): ту же выплату провёл запрос из соседней вкладки
    if (booked()) throw new MoneyInputError('Уже проведена', undefined, 409);
    throw err;
  }
}
