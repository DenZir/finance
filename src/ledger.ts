/**
 * Учёт: кошельки, операции и проводки, балансы и отчёты.
 *
 * Все записи — только здесь. Операция и её проводки пишутся одной транзакцией:
 * перевод, у которого списание записалось, а зачисление нет, — это деньги,
 * которые исчезли из учёта.
 */
import type { Db } from './db/index.js';
import { MoneyInputError, parsePct, pctOf, toRub } from './money.js';

export type WalletKind = 'provider' | 'crypto' | 'card' | 'cash';
export const WALLET_KINDS: readonly WalletKind[] = ['provider', 'crypto', 'card', 'cash'];
export type OpKind = 'income' | 'expense' | 'transfer' | 'payout' | 'payin' | 'adjust';

export interface Wallet {
  id: number;
  name: string;
  currency: string;
  kind: WalletKind;
  feePct: number;
  archived: boolean;
  /** для импорта: vpn:platega, vpn:cryptobot; null — обычный кошелёк */
  role: string | null;
}

export interface Project {
  id: number;
  name: string;
  partnerPct: number;
  /** у заведённых при установке — постоянный код (projects.code); свои — null */
  code: string | null;
}

export interface Category {
  id: number;
  kind: 'income' | 'expense';
  name: string;
  code: string | null;
}

export function listWallets(db: Db): Wallet[] {
  return (db.prepare('SELECT * FROM wallets ORDER BY archived, id').all() as any[]).map((w) => ({
    id: w.id, name: w.name, currency: w.currency, kind: w.kind, feePct: w.fee_pct, archived: w.archived === 1, role: w.role ?? null,
  }));
}

export function getWallet(db: Db, id: number): Wallet {
  const w = listWallets(db).find((x) => x.id === id);
  if (!w) throw new MoneyInputError('такого кошелька нет');
  return w;
}

export function listProjects(db: Db): Project[] {
  return (db.prepare('SELECT * FROM projects WHERE archived = 0 ORDER BY id').all() as any[]).map((p) => ({ id: p.id, name: p.name, partnerPct: p.partner_pct, code: p.code ?? null }));
}

export function listCategories(db: Db): Category[] {
  return (db.prepare('SELECT * FROM categories WHERE archived = 0 ORDER BY kind, id').all() as any[]).map((c) => ({ id: c.id, kind: c.kind, name: c.name, code: c.code ?? null }));
}

/**
 * Вид и проект, которые нужны импортам и боту, — по коду, а не по названию:
 * владелец может их переименовать. Убранный в архив тоже находится — архив
 * прячет его из выбора, но не отрывает от него новые операции импорта.
 */
export function categoryIdByCode(db: Db, code: string): number | null {
  return (db.prepare('SELECT id FROM categories WHERE code = ?').get(code) as { id: number } | undefined)?.id ?? null;
}

export function projectIdByCode(db: Db, code: string): number | null {
  return (db.prepare('SELECT id FROM projects WHERE code = ?').get(code) as { id: number } | undefined)?.id ?? null;
}

const CURRENCY = /^[A-Z]{2,6}$/;

export function createWallet(db: Db, input: { name: string; currency: string; kind: WalletKind; feePct?: number }, now = Date.now()): number {
  const name = input.name.trim();
  const currency = input.currency.trim().toUpperCase();
  if (!name) throw new MoneyInputError('у кошелька нет названия');
  if (!CURRENCY.test(currency)) throw new MoneyInputError('валюта — код вроде RUB, USDT, TON');
  if (!WALLET_KINDS.includes(input.kind)) throw new MoneyInputError('неизвестный вид кошелька');
  const info = db
    .prepare('INSERT INTO wallets (name, currency, kind, fee_pct, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(name, currency, input.kind, input.feePct ?? 0, now);
  return Number(info.lastInsertRowid);
}

export function updateWallet(db: Db, id: number, patch: { name?: string; feePct?: number; archived?: boolean }): void {
  getWallet(db, id);
  if (patch.name !== undefined) {
    if (!patch.name.trim()) throw new MoneyInputError('у кошелька нет названия');
    db.prepare('UPDATE wallets SET name = ? WHERE id = ?').run(patch.name.trim(), id);
  }
  if (patch.feePct !== undefined) db.prepare('UPDATE wallets SET fee_pct = ? WHERE id = ?').run(patch.feePct, id);
  if (patch.archived !== undefined) db.prepare('UPDATE wallets SET archived = ? WHERE id = ?').run(patch.archived ? 1 : 0, id);
}

function checkRef(db: Db, table: 'projects' | 'categories', id: number | null | undefined, kind?: 'income' | 'expense'): number | null {
  if (id == null) return null;
  const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as any;
  if (!row) throw new MoneyInputError(table === 'projects' ? 'такого проекта нет' : 'такого вида нет');
  if (kind && row.kind !== kind) throw new MoneyInputError(kind === 'income' ? 'это вид расхода, а не дохода' : 'это вид дохода, а не расхода');
  return id;
}

interface OpBase {
  at: number;
  projectId?: number | null;
  note?: string;
  source?: string;
  sourceRef?: string | null;
  /** часть оплаты или взаимозачёта с человеком (debts.ts) */
  paymentId?: number | null;
}

function insertOp(db: Db, kind: OpKind, base: OpBase, categoryId: number | null, grossRub: number, feeRub: number, now: number): number {
  const info = db
    .prepare(
      `INSERT INTO operations (kind, at, project_id, category_id, note, gross_rub, fee_rub, source, source_ref, payment_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(kind, base.at, base.projectId ?? null, categoryId, (base.note ?? '').trim(), grossRub, feeRub, base.source ?? 'manual', base.sourceRef ?? null, base.paymentId ?? null, now);
  return Number(info.lastInsertRowid);
}

function insertEntry(db: Db, opId: number, walletId: number, amount: number, rub: number): void {
  db.prepare('INSERT INTO entries (op_id, wallet_id, amount, rub) VALUES (?, ?, ?, ?)').run(opId, walletId, amount, rub);
}

/**
 * Пересчитывает поправки «Остатка» по порядку: каждая — разница между вписанным
 * остатком и тем, что насчитано на тот момент (операции до него включительно и
 * предыдущие поправки). Зовётся после любой записи: оплата, импортированная
 * задним числом, иначе сдвинула бы вписанный остаток.
 */
export function recomputeAdjustments(db: Db): void {
  const adjusts = db
    .prepare(
      `SELECT o.id, o.at, o.target, o.rate, e.id AS entryId, e.wallet_id AS walletId
       FROM operations o JOIN entries e ON e.op_id = o.id
       WHERE o.kind = 'adjust' ORDER BY o.at, o.id`
    )
    .all() as { id: number; at: number; target: number; rate: number | null; entryId: number; walletId: number }[];
  const before = db.prepare(
    `SELECT COALESCE(SUM(e.amount), 0) AS s FROM entries e JOIN operations o ON o.id = e.op_id
     WHERE e.wallet_id = ? AND e.id != ?
       AND ((o.kind != 'adjust' AND o.at <= ?) OR (o.kind = 'adjust' AND (o.at < ? OR (o.at = ? AND o.id < ?))))`
  );
  const update = db.prepare('UPDATE entries SET amount = ?, rub = ? WHERE id = ?');
  for (const a of adjusts) {
    const counted = (before.get(a.walletId, a.entryId, a.at, a.at, a.at, a.id) as { s: number }).s;
    const diff = a.target - counted;
    update.run(diff, toRub(diff, a.rate ?? 1), a.entryId);
  }
}

/**
 * Доход: сумма, которую заплатил покупатель, и комиссия платёжки с неё. На
 * кошелёк ложится сумма за вычетом комиссии — ровно то, что платёжка покажет у
 * себя. Комиссия по умолчанию — ставка кошелька (Platega 14 %, CryptoBot 3 %).
 */
export function addIncome(
  db: Db,
  input: OpBase & {
    walletId: number;
    amount: number;
    feePct?: number;
    rate: number;
    categoryId?: number | null;
    /** точная сумма в ₽, если она известна (цена заказа), а в валюту кошелька пересчитано по курсу */
    grossRub?: number;
  },
  now = Date.now()
): number {
  const wallet = getWallet(db, input.walletId);
  const feePct = input.feePct ?? wallet.feePct;
  const fee = pctOf(input.amount, feePct);
  const net = input.amount - fee;
  const grossRub = input.grossRub ?? toRub(input.amount, input.rate);
  const feeRub = input.grossRub === undefined ? toRub(fee, input.rate) : pctOf(input.grossRub, feePct);
  return db.transaction(() => {
    const id = insertOp(db, 'income', input, checkRef(db, 'categories', input.categoryId, 'income'), grossRub, feeRub, now);
    checkRef(db, 'projects', input.projectId);
    insertEntry(db, id, wallet.id, net, grossRub - feeRub);
    recomputeAdjustments(db);
    return id;
  })();
}

/** Расход с кошелька. У проекта с партнёром его доля расхода сама уменьшит долг перед ним (partnerDebts). */
export function addExpense(
  db: Db,
  input: OpBase & {
    walletId: number;
    amount: number;
    rate: number;
    categoryId?: number | null;
    /** точная сумма в ₽ (доля оплаты человеку), а в валюту кошелька пересчитано по курсу */
    grossRub?: number;
  },
  now = Date.now()
): number {
  const wallet = getWallet(db, input.walletId);
  const rub = input.grossRub ?? toRub(input.amount, input.rate);
  return db.transaction(() => {
    const id = insertOp(db, 'expense', input, checkRef(db, 'categories', input.categoryId, 'expense'), rub, 0, now);
    checkRef(db, 'projects', input.projectId);
    insertEntry(db, id, wallet.id, -input.amount, -rub);
    recomputeAdjustments(db);
    return id;
  })();
}

/**
 * Перевод, вывод или обмен: сколько ушло с одного кошелька и сколько пришло на
 * другой. Комиссию вписывать не нужно — это разница между ушедшим и пришедшим
 * в рублях: так в неё попадают и 3 % вывода, и наценка Rapira, и курс, сколько
 * бы они ни менялись (владелец, 2026-10-19).
 */
export function addTransfer(
  db: Db,
  input: OpBase & { fromWalletId: number; amount: number; fromRate: number; toWalletId: number; toAmount: number; toRate: number },
  now = Date.now()
): number {
  if (input.fromWalletId === input.toWalletId) throw new MoneyInputError('перевод самому себе');
  const from = getWallet(db, input.fromWalletId);
  const to = getWallet(db, input.toWalletId);
  const outRub = toRub(input.amount, input.fromRate);
  const inRub = toRub(input.toAmount, input.toRate);
  return db.transaction(() => {
    const id = insertOp(db, 'transfer', input, null, outRub, outRub - inRub, now);
    insertEntry(db, id, from.id, -input.amount, -outRub);
    insertEntry(db, id, to.id, input.toAmount, inRub);
    recomputeAdjustments(db);
    return id;
  })();
}

function partnerProject(db: Db, projectId: number | null | undefined): Project {
  if (projectId == null) throw new MoneyInputError('выберите проект с партнёром');
  const project = listProjects(db).find((p) => p.id === projectId);
  if (!project) throw new MoneyInputError('такого проекта нет');
  if (!project.partnerPct) throw new MoneyInputError(`у проекта «${project.name}» нет партнёра`);
  return project;
}

/**
 * Расчёт с партнёром деньгами: «Партнёру» — владелец докидывает ему (payout,
 * долг перед ним меньше), «От партнёра» — партнёр докидывает владельцу разницу
 * (payin, его долг меньше). Ни то ни другое не доход и не расход.
 */
function addSettlement(db: Db, kind: 'payout' | 'payin', input: OpBase & { walletId: number; amount: number; rate: number; projectId: number }, now: number): number {
  const wallet = getWallet(db, input.walletId);
  partnerProject(db, input.projectId);
  const rub = toRub(input.amount, input.rate);
  const sign = kind === 'payout' ? -1 : 1;
  return db.transaction(() => {
    const id = insertOp(db, kind, input, null, rub, 0, now);
    insertEntry(db, id, wallet.id, sign * input.amount, sign * rub);
    recomputeAdjustments(db);
    return id;
  })();
}

/** Выплата партнёру его доли по проекту — уменьшает долг перед ним. */
export function addPayout(db: Db, input: OpBase & { walletId: number; amount: number; rate: number; projectId: number }, now = Date.now()): number {
  return addSettlement(db, 'payout', input, now);
}

/** Партнёр докинул разницу — деньги на кошелёк владельца, его долг меньше. */
export function addPayin(db: Db, input: OpBase & { walletId: number; amount: number; rate: number; projectId: number }, now = Date.now()): number {
  return addSettlement(db, 'payin', input, now);
}

/**
 * Расход проекта, который партнёр оплатил из своих денег: кошельки владельца не
 * трогает, а в расходы проекта, в итоги и в «Чистыми» входит, как любой другой.
 * Владелец остаётся должен партнёру эту сумму за вычетом его доли (partnerDebts).
 */
export function addPartnerExpense(
  db: Db,
  input: OpBase & { amount: number; currency: string; rate: number; categoryId?: number | null },
  now = Date.now()
): number {
  partnerProject(db, input.projectId);
  const currency = String(input.currency ?? '').trim().toUpperCase();
  if (!/^[A-Z]{2,6}$/.test(currency)) throw new MoneyInputError('валюта — код вроде RUB, USD, USDT');
  if (!(input.amount > 0)) throw new MoneyInputError('сумма больше нуля');
  const rub = toRub(input.amount, input.rate);
  return db.transaction(() => {
    const id = insertOp(db, 'expense', input, checkRef(db, 'categories', input.categoryId, 'expense'), rub, 0, now);
    db.prepare("UPDATE operations SET paid_by = 'partner', paid_amount = ?, paid_currency = ? WHERE id = ?").run(input.amount, currency, id);
    return id;
  })();
}

/**
 * Доход или расход без проводок — для взаимозачёта (debts.ts, владелец,
 * 2026-10-31): он должен за продажу, владелец ему — за закуп, и обе стороны
 * закрываются на одну сумму без движения денег. Кошельки не меняются, а в итоги,
 * «Доход» и «Чистыми» операции входят как обычные: выручка и закуп были. Как
 * addPartnerExpense, но без paid_by — платить никто не платил.
 */
export function addOffsetOp(
  db: Db,
  kind: 'income' | 'expense',
  input: OpBase & { grossRub: number; categoryId?: number | null },
  now = Date.now()
): number {
  if (!(input.grossRub > 0)) throw new MoneyInputError('сумма больше нуля');
  return db.transaction(() => {
    const id = insertOp(db, kind, input, checkRef(db, 'categories', input.categoryId, kind), input.grossRub, 0, now);
    checkRef(db, 'projects', input.projectId);
    return id;
  })();
}

/**
 * «Остаток»: сколько на кошельке на самом деле на этот момент — по кабинету
 * платёжки или кошелька. Разница с насчитанным ложится поправкой, которая не
 * доход и не расход: начальные остатки и сверка не трогают отчёт.
 */
export function addAdjustment(
  db: Db,
  input: { at: number; walletId: number; balance: number; rate: number; note?: string },
  now = Date.now()
): number {
  const wallet = getWallet(db, input.walletId);
  if (input.balance < 0) throw new MoneyInputError('остаток не бывает отрицательным');
  return db.transaction(() => {
    const id = insertOp(db, 'adjust', { at: input.at, note: input.note }, null, 0, 0, now);
    db.prepare('UPDATE operations SET target = ?, rate = ? WHERE id = ?').run(input.balance, input.rate, id);
    insertEntry(db, id, wallet.id, 0, 0);
    recomputeAdjustments(db);
    return id;
  })();
}

/**
 * Операция — часть оплаты человеку или взаимозачёта (payment_id): удаляется вся
 * оплата целиком. Иначе удаление одной позиции оставило бы оплату разорванной —
 * деньги пришли одним переводом, а в учёте половина его исчезла.
 */
export function deleteOperation(db: Db, id: number): boolean {
  return db.transaction(() => {
    const row = db.prepare('SELECT payment_id FROM operations WHERE id = ?').get(id) as { payment_id: number | null } | undefined;
    if (!row) return false;
    if (row.payment_id !== null) return deletePayment(db, row.payment_id);
    db.prepare('DELETE FROM operations WHERE id = ?').run(id);
    recomputeAdjustments(db);
    return true;
  })();
}

/** Оплата или взаимозачёт с человеком — со всеми операциями по позициям и авансом. */
export function deletePayment(db: Db, paymentId: number): boolean {
  return db.transaction(() => {
    db.prepare('DELETE FROM operations WHERE payment_id = ?').run(paymentId);
    const deleted = db.prepare('DELETE FROM payments WHERE id = ?').run(paymentId).changes > 0;
    recomputeAdjustments(db);
    return deleted;
  })();
}

export interface OperationRow {
  id: number;
  kind: OpKind;
  at: number;
  projectId: number | null;
  categoryId: number | null;
  note: string;
  grossRub: number;
  feeRub: number;
  source: string;
  /** у «Остатка» — вписанный остаток, микро в валюте кошелька */
  target: number | null;
  /** расход оплатил партнёр — проводок нет, сумма в его валюте здесь */
  paidBy: 'partner' | null;
  paidAmount: number | null;
  paidCurrency: string | null;
  /** часть оплаты с человеком: удаление операции удалит всю оплату */
  paymentId: number | null;
  entries: { walletId: number; amount: number; rub: number }[];
}

export function listOperations(db: Db, from: number, to: number): OperationRow[] {
  const ops = db.prepare('SELECT * FROM operations WHERE at >= ? AND at < ? ORDER BY at DESC, id DESC').all(from, to) as any[];
  if (!ops.length) return [];
  const entries = db
    .prepare(`SELECT * FROM entries WHERE op_id IN (${ops.map(() => '?').join(',')}) ORDER BY id`)
    .all(...ops.map((o) => o.id)) as any[];
  return ops.map((o) => ({
    id: o.id, kind: o.kind, at: o.at, projectId: o.project_id, categoryId: o.category_id, note: o.note,
    grossRub: o.gross_rub, feeRub: o.fee_rub, source: o.source, target: o.target ?? null,
    paidBy: o.paid_by ?? null, paidAmount: o.paid_amount ?? null, paidCurrency: o.paid_currency ?? null,
    paymentId: o.payment_id ?? null,
    entries: entries.filter((e) => e.op_id === o.id).map((e) => ({ walletId: e.wallet_id, amount: e.amount, rub: e.rub })),
  }));
}

/** Остаток каждого кошелька в его валюте — сумма проводок. */
export function balances(db: Db): Map<number, number> {
  const rows = db.prepare('SELECT wallet_id AS id, SUM(amount) AS sum FROM entries GROUP BY wallet_id').all() as { id: number; sum: number }[];
  return new Map(rows.map((r) => [r.id, r.sum]));
}

/** Деньги проекта с партнёром за период — из чего складывается расчёт с ним. */
export interface PartnerSums {
  /** доход за вычетом комиссий — оплаты лежат у владельца */
  income: number;
  /** расходы, которые оплатил владелец */
  expenseOwner: number;
  /** расходы, которые оплатил партнёр из своих денег */
  expensePartner: number;
  /** владелец докинул партнёру */
  paidOut: number;
  /** партнёр докинул владельцу */
  paidIn: number;
}
export interface PartnerDebt extends PartnerSums {
  projectId: number;
  name: string;
  pct: number;
  /** доля партнёра в доходе и в расходах */
  incomeShare: number;
  expenseShare: number;
  /** сколько владелец должен партнёру; отрицательное — партнёр должен владельцу */
  owed: number;
  /** прежние имена: весь расход и выплаченное партнёру */
  expense: number;
  paid: number;
}

/**
 * Сколько владелец должен партнёру: его доля дохода за вычетом комиссий, минус
 * его доля всех расходов — кто бы их ни оплатил, — плюс то, что партнёр оплатил
 * сам, минус то, что владелец ему докинул, плюс то, что партнёр докинул
 * владельцу. Пример пополам: доход 20 000, владелец заплатил 2 000, партнёр
 * 3 000 → 10 000 − 2 500 + 3 000 = 10 500; у обоих остаётся по 7 500.
 */
export function owedFrom(s: PartnerSums, pct: number): number {
  return pctOf(s.income, pct) - pctOf(s.expenseOwner + s.expensePartner, pct) + s.expensePartner - s.paidOut + s.paidIn;
}

const PARTNER_SUMS = `
  COALESCE(SUM(CASE WHEN kind = 'income' THEN gross_rub - fee_rub END), 0) AS income,
  COALESCE(SUM(CASE WHEN kind = 'expense' AND paid_by IS NULL THEN gross_rub END), 0) AS expenseOwner,
  COALESCE(SUM(CASE WHEN kind = 'expense' AND paid_by = 'partner' THEN gross_rub END), 0) AS expensePartner,
  COALESCE(SUM(CASE WHEN kind = 'payout' THEN gross_rub END), 0) AS paidOut,
  COALESCE(SUM(CASE WHEN kind = 'payin' THEN gross_rub END), 0) AS paidIn`;

export function partnerDebts(db: Db): PartnerDebt[] {
  return listProjects(db)
    .filter((p) => p.partnerPct > 0)
    .map((p) => {
      const s = db.prepare(`SELECT ${PARTNER_SUMS} FROM operations WHERE project_id = ?`).get(p.id) as PartnerSums;
      return {
        projectId: p.id, name: p.name, pct: p.partnerPct, ...s,
        incomeShare: pctOf(s.income, p.partnerPct), expenseShare: pctOf(s.expenseOwner + s.expensePartner, p.partnerPct),
        owed: owedFrom(s, p.partnerPct), expense: s.expenseOwner + s.expensePartner, paid: s.paidOut,
      };
    });
}

/**
 * Расшифровка расчёта с партнёром по месяцам (по Москве): что набежало за месяц
 * и сколько владелец должен на его конец. Плюс сами операции расчёта — расходы,
 * оплаченные партнёром, выплаты в обе стороны и выплаты рефоводам.
 *
 * referrers — сколько из расходов владельца ушло рефоводам (referrers.ts): это
 * часть expenseOwner, а не отдельное слагаемое, и долг (owedFrom) от неё не
 * меняется. Показывается отдельно, потому что эти расходы партнёр сам не видит:
 * выплаты отмечает владелец, и по строке «в т.ч. рефоводам» их можно сверить.
 */
export function partnerSettlement(db: Db, projectId: number) {
  const p = partnerProject(db, projectId);
  const rows = db
    .prepare(`SELECT strftime('%Y-%m', (at + 10800000) / 1000, 'unixepoch') AS month, ${PARTNER_SUMS},
                     COALESCE(SUM(CASE WHEN kind = 'expense' AND source = 'referrers' THEN gross_rub END), 0) AS referrers
              FROM operations WHERE project_id = ? GROUP BY month ORDER BY month`)
    .all(p.id) as (PartnerSums & { month: string; referrers: number })[];
  let balance = 0;
  const months = rows.map((r) => {
    const accrued = owedFrom({ ...r, paidOut: 0, paidIn: 0 }, p.partnerPct);
    balance += accrued - r.paidOut + r.paidIn;
    return { ...r, accrued, owed: balance };
  });
  const ops = db
    .prepare(`SELECT o.id, o.kind, o.at, o.category_id AS categoryId, o.note, o.gross_rub AS grossRub, o.source,
                     o.paid_amount AS paidAmount, o.paid_currency AS paidCurrency,
                     (SELECT wallet_id FROM entries e WHERE e.op_id = o.id LIMIT 1) AS walletId
              FROM operations o
              WHERE o.project_id = ? AND (o.kind IN ('payout', 'payin') OR o.paid_by = 'partner' OR o.source = 'referrers')
              ORDER BY o.at DESC, o.id DESC LIMIT 200`)
    .all(p.id);
  return { ...partnerDebts(db).find((d) => d.projectId === p.id)!, referrers: months.reduce((s, m) => s + m.referrers, 0), months, ops };
}

export interface MonthReport {
  income: { categoryId: number | null; projectId: number | null; rub: number }[];
  expense: { categoryId: number | null; projectId: number | null; rub: number }[];
  incomeFees: number;
  transferFees: number;
  totalIncome: number;
  totalExpense: number;
  net: number;
}

/**
 * Итоги периода в рублях: доход по видам и проектам (до комиссий), комиссии
 * платёжек и потери при выводе отдельно, расходы. Чистыми — доход минус всё это.
 * Выплаты партнёру не расход: это его доля, а не трата.
 */
export function monthReport(db: Db, from: number, to: number): MonthReport {
  const group = (kind: OpKind) =>
    (db
      .prepare(
        `SELECT category_id AS categoryId, project_id AS projectId, SUM(gross_rub) AS rub
         FROM operations WHERE kind = ? AND at >= ? AND at < ? GROUP BY category_id, project_id ORDER BY rub DESC`
      )
      .all(kind, from, to) as { categoryId: number | null; projectId: number | null; rub: number }[]);
  const feeSum = (kind: OpKind) =>
    (db.prepare('SELECT COALESCE(SUM(fee_rub), 0) AS s FROM operations WHERE kind = ? AND at >= ? AND at < ?').get(kind, from, to) as { s: number }).s;
  const income = group('income');
  const expense = group('expense');
  const incomeFees = feeSum('income');
  const transferFees = feeSum('transfer');
  const totalIncome = income.reduce((s, r) => s + r.rub, 0);
  const totalExpense = expense.reduce((s, r) => s + r.rub, 0);
  return { income, expense, incomeFees, transferFees, totalIncome, totalExpense, net: totalIncome - incomeFees - transferFees - totalExpense };
}

/** Начало месяца по Москве (UTC+3, без перехода на летнее время) и начало следующего, в UTC мс. */
export function monthRange(month: string): { from: number; to: number } {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) throw new MoneyInputError('месяц — в виде 2026-10');
  const y = Number(m[1]), mo = Number(m[2]);
  if (mo < 1 || mo > 12) throw new MoneyInputError('месяц — в виде 2026-10');
  const MSK = 3 * 3600_000;
  return { from: Date.UTC(y, mo - 1, 1) - MSK, to: Date.UTC(y, mo, 1) - MSK };
}

export type MonthTotals = Pick<MonthReport, 'totalIncome' | 'incomeFees' | 'transferFees' | 'totalExpense' | 'net'> & { month: string };

export interface YearReport {
  year: number;
  /** январь…декабрь по Москве; месяцы без операций, в том числе будущие, — нули */
  months: MonthTotals[];
  /** весь год — по видам и проектам, как итоги месяца */
  total: MonthReport;
}

/**
 * Итоги года: каждый месяц — тем же monthReport, что и «Итоги месяца», а не
 * разбивкой годовых операций, чтобы строка месяца в году совпадала с его
 * собственной страницей до копейки. Всегда двенадцать месяцев: у текущего года
 * будущие просто пустые.
 */
export function yearReport(db: Db, year: number): YearReport {
  if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new MoneyInputError('год — от 2000 до 2100');
  const months = Array.from({ length: 12 }, (_, i): MonthTotals => {
    const month = `${year}-${String(i + 1).padStart(2, '0')}`;
    const { from, to } = monthRange(month);
    const { totalIncome, incomeFees, transferFees, totalExpense, net } = monthReport(db, from, to);
    return { month, totalIncome, incomeFees, transferFees, totalExpense, net };
  });
  const total = monthReport(db, monthRange(`${year}-01`).from, monthRange(`${year}-12`).to);
  return { year, months, total };
}

export interface IncomeBucket {
  /** ГГГГ-ММ-ДД (по дням) или ГГГГ-ММ (по месяцам), по Москве */
  key: string;
  /** income — доход; expense — расход; transfer — потери при выводе и обмене (в fee) */
  kind: 'income' | 'expense' | 'transfer';
  categoryId: number | null;
  projectId: number | null;
  /** ₽-микро до комиссии */
  gross: number;
  /** ₽-микро комиссии платёжки */
  fee: number;
}

/**
 * Доход, расходы и потери при выводе за период по дням (или месяцам) × вид ×
 * проект — для графика и ленты дней. Страница сама складывает по виду или по
 * проекту, до комиссий или без, считает «чистыми» и долю владельца в проекте с
 * партнёром. Выплаты партнёру и «Остаток» сюда не входят: это не доход и не трата.
 */
export function incomeSeries(db: Db, from: number, to: number, by: 'day' | 'month'): IncomeBucket[] {
  // день по Москве: UTC+3 без перехода на летнее время
  const fmt = by === 'day' ? '%Y-%m-%d' : '%Y-%m';
  return db
    .prepare(
      `SELECT strftime('${fmt}', (at + 10800000) / 1000, 'unixepoch') AS key, kind, category_id AS categoryId, project_id AS projectId,
              SUM(gross_rub) AS gross, SUM(fee_rub) AS fee
       FROM operations WHERE kind IN ('income', 'expense', 'transfer') AND at >= ? AND at < ?
       GROUP BY key, kind, category_id, project_id ORDER BY key, kind`
    )
    .all(from, to) as IncomeBucket[];
}

// --- виды и проекты: владелец заводит свои, переименовывает и убирает в архив ---

export interface CatalogItem {
  id: number;
  name: string;
  code: string | null;
  archived: boolean;
  /** сколько операций с ним — показать, прежде чем убрать в архив */
  used: number;
}

export function listCatalog(db: Db): {
  categories: (CatalogItem & { kind: 'income' | 'expense' })[];
  projects: (CatalogItem & { partnerPct: number })[];
} {
  const cats = db
    .prepare('SELECT c.*, (SELECT COUNT(*) FROM operations o WHERE o.category_id = c.id) AS used FROM categories c ORDER BY c.kind, c.archived, c.id')
    .all() as any[];
  const prjs = db
    .prepare('SELECT p.*, (SELECT COUNT(*) FROM operations o WHERE o.project_id = p.id) AS used FROM projects p ORDER BY p.archived, p.id')
    .all() as any[];
  return {
    categories: cats.map((c) => ({ id: c.id, kind: c.kind, name: c.name, code: c.code ?? null, archived: c.archived === 1, used: c.used })),
    projects: prjs.map((p) => ({ id: p.id, name: p.name, partnerPct: p.partner_pct, code: p.code ?? null, archived: p.archived === 1, used: p.used })),
  };
}

function catalogName(v: unknown): string {
  const name = String(v ?? '').trim().replace(/\s+/g, ' ');
  if (!name) throw new MoneyInputError('нужно название');
  if (name.length > 60) throw new MoneyInputError('название — до 60 знаков');
  return name;
}

function assertFreeName(db: Db, table: 'categories' | 'projects', name: string, id: number | null, kind?: string): void {
  const rows = db.prepare(`SELECT id, name${table === 'categories' ? ', kind' : ''} FROM ${table} WHERE archived = 0`).all() as any[];
  const taken = rows.find((r) => r.id !== id && (kind === undefined || r.kind === kind) && r.name.toLowerCase() === name.toLowerCase());
  if (taken) throw new MoneyInputError(`«${taken.name}» уже есть`);
}

export function createCategory(db: Db, input: { kind: unknown; name: unknown }): number {
  if (input.kind !== 'income' && input.kind !== 'expense') throw new MoneyInputError('вид — дохода или расхода');
  const name = catalogName(input.name);
  assertFreeName(db, 'categories', name, null, input.kind);
  return Number(db.prepare('INSERT INTO categories (kind, name) VALUES (?, ?)').run(input.kind, name).lastInsertRowid);
}

/** Переименовать можно любой; в архив — только свой: заведённые нужны импортам и боту. */
export function updateCategory(db: Db, id: number, patch: { name?: unknown; archived?: unknown }): void {
  const row = db.prepare('SELECT * FROM categories WHERE id = ?').get(id) as any;
  if (!row) throw new MoneyInputError('такого вида нет');
  if (patch.name !== undefined) {
    const name = catalogName(patch.name);
    assertFreeName(db, 'categories', name, id, row.kind);
    db.prepare('UPDATE categories SET name = ? WHERE id = ?').run(name, id);
  }
  if (patch.archived !== undefined) {
    if (patch.archived && row.code) throw new MoneyInputError(`«${row.name}» нужен импорту или боту — его можно только переименовать`);
    if (!patch.archived) assertFreeName(db, 'categories', row.name, id, row.kind);
    db.prepare('UPDATE categories SET archived = ? WHERE id = ?').run(patch.archived ? 1 : 0, id);
  }
}

export function createProject(db: Db, input: { name: unknown; partnerPct?: unknown }): number {
  const name = catalogName(input.name);
  assertFreeName(db, 'projects', name, null);
  const pct = input.partnerPct === undefined || input.partnerPct === '' ? 0 : parsePct(input.partnerPct);
  return Number(db.prepare('INSERT INTO projects (name, partner_pct) VALUES (?, ?)').run(name, pct).lastInsertRowid);
}

/**
 * Доля партнёра меняется для всего проекта сразу — долг перед ним считается
 * по всем операциям проекта с текущей долей (partnerDebts).
 */
export function updateProject(db: Db, id: number, patch: { name?: unknown; partnerPct?: unknown; archived?: unknown }): void {
  const row = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as any;
  if (!row) throw new MoneyInputError('такого проекта нет');
  if (patch.name !== undefined) {
    const name = catalogName(patch.name);
    assertFreeName(db, 'projects', name, id);
    db.prepare('UPDATE projects SET name = ? WHERE id = ?').run(name, id);
  }
  if (patch.partnerPct !== undefined) {
    const pct = patch.partnerPct === '' ? 0 : parsePct(patch.partnerPct);
    db.prepare('UPDATE projects SET partner_pct = ? WHERE id = ?').run(pct, id);
  }
  if (patch.archived !== undefined) {
    if (patch.archived && row.code) throw new MoneyInputError(`«${row.name}» нужен импорту или боту — его можно только переименовать`);
    if (!patch.archived) assertFreeName(db, 'projects', row.name, id);
    db.prepare('UPDATE projects SET archived = ? WHERE id = ?').run(patch.archived ? 1 : 0, id);
  }
}
