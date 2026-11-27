/**
 * HTTP: вход через Telegram, API для страницы и сама страница.
 * Всё под /api — только для владельца с живой сессией.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import type { Db } from './db/index.js';
import type { Config } from './config.js';
import { SESSION_COOKIE, SESSION_MS, checkTelegramLogin, createSession, dropSession, sessionUser } from './auth.js';
import { MoneyInputError, parseAmount, parsePct, parseRate } from './money.js';
import {
  WALLET_KINDS, addAdjustment, addExpense, addIncome, addPartnerExpense, addPayin, addPayout, addTransfer, balances, createWallet, deleteOperation, getWallet,
  createCategory, createProject, incomeSeries, listCatalog, listCategories, updateCategory, updateProject, listOperations, listProjects, listWallets, monthRange, monthReport, partnerDebts, partnerSettlement, updateWallet, yearReport,
  type Wallet,
  type WalletKind,
} from './ledger.js';
import { currentRate, type RateFetcher } from './rates.js';
import { adDebts, bulkMark, listDeals, payDeal, payDeals, setBarter, setDealPerson, setWaiting } from './ads.js';
import { listSkipped, listUnsorted, resolveVpn, restoreVpn } from './vpn.js';
import { bookReferrerPayout, listReferrerPayouts } from './referrers.js';
import { createRecurring, deleteRecurring, listRecurring, payRecurring, skipRecurring, updateRecurring } from './recurring.js';
import { partnerCheck, partnerCounted, partnerWallet } from './partner.js';
import { createWelcome, deleteFix, deleteWelcome, deleteWelcomeLink, fixWelcome, listWelcome, newWelcomeLink, payFix, updateWelcome, welcomeDebts } from './welcome.js';
import { createPerson, mergePeople, renamePerson } from './people.js';
import { closeDebt, debtTotals, deletePayment, offsetPerson, payPerson, personDebt, personDebts } from './debts.js';
import { expectedSeries } from './expected.js';
import { adPaymentsFeed, feedKeyOk } from './feed.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

export interface AppDeps {
  db: Db;
  /**
   * vpnProject — необязательный: без него выплаты рефоводам не проводятся (referrers.ts);
   * feedKey — тоже: без него выдачи для аналитики нет (feed.ts)
   */
  config: Pick<Config, 'botToken' | 'botUsername' | 'ownerIds'> & { vpnProject?: string | null; feedKey?: string | null };
  fetchRate: RateFetcher;
  now?: () => number;
}

const optId = (v: unknown): number | null => (v === undefined || v === null || v === '' ? null : Number(v));
const reqId = (v: unknown, what: string): number => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new MoneyInputError(`не выбран ${what}`);
  return n;
};

export function createApp({ db, config, fetchRate, now = Date.now }: AppDeps) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());

  // Курс для операции: рубль — 1, вписан руками — он, иначе текущий.
  const rateFor = async (currency: string, typed: unknown): Promise<number> => {
    if (currency === 'RUB') return 1;
    if (typed !== undefined && typed !== null && String(typed).trim() !== '') return parseRate(typed);
    const r = await currentRate(db, currency, fetchRate, now());
    if (r === null) throw new MoneyInputError(`нет курса ${currency} — впишите его руками`);
    return r;
  };

  // --- вход ---------------------------------------------------------------
  app.get('/api/login-info', (_req, res) => {
    res.json({ botUsername: config.botUsername });
  });

  // Виджет Telegram перенаправляет сюда с данными пользователя в адресе.
  app.get('/auth/telegram', (req, res) => {
    const check = checkTelegramLogin(req.query as Record<string, unknown>, config.botToken, config.ownerIds, Math.floor(now() / 1000));
    if (!check.ok) {
      console.warn(`[auth] вход отклонён: ${check.reason}`);
      res.redirect(`/?login_error=${encodeURIComponent(check.reason)}`);
      return;
    }
    const token = createSession(db, check.tgId, now());
    res.cookie(SESSION_COOKIE, token, { httpOnly: true, secure: req.secure || req.get('x-forwarded-proto') === 'https', sameSite: 'lax', maxAge: SESSION_MS });
    res.redirect('/');
  });

  app.post('/auth/logout', (req, res) => {
    dropSession(db, req.cookies?.[SESSION_COOKIE]);
    res.clearCookie(SESSION_COOKIE);
    res.json({ ok: true });
  });

  // --- выдача для tg-analytics ----------------------------------------------
  // Вне /api: там только сессия владельца, а это — сервис со своим ключом, и
  // пускает он ровно к этому снимку. Ключ не задан — выдачи нет вовсе.
  app.get('/feed/ad-payments', (req, res) => {
    const key = config.feedKey;
    if (!key) {
      res.status(404).json({ error: 'выдача для аналитики выключена (ANALYTICS_FEED_KEY)' });
      return;
    }
    if (!feedKeyOk(req.get('x-api-key'), key)) {
      res.status(401).json({ error: 'нужен ключ' });
      return;
    }
    res.json(adPaymentsFeed(db, now()));
  });

  const requireOwner = (req: Request, res: Response, next: NextFunction) => {
    if (!sessionUser(db, req.cookies?.[SESSION_COOKIE], config.ownerIds, now())) {
      res.status(401).json({ error: 'нужно войти' });
      return;
    }
    next();
  };
  app.use('/api', requireOwner);

  // --- данные --------------------------------------------------------------
  app.get('/api/state', async (_req, res, next) => {
    try {
      const bal = balances(db);
      type WalletView = Wallet & { balance: number; rate: number | null; rubEstimate: number | null };
      const wallets: WalletView[] = [];
      for (const w of listWallets(db)) {
        const balance = bal.get(w.id) ?? 0;
        const rate = await currentRate(db, w.currency, fetchRate, now());
        wallets.push({ ...w, balance, rate, rubEstimate: rate === null ? null : Math.round(balance * rate) });
      }
      const sum = (pick: (w: WalletView) => boolean) =>
        wallets.filter((w) => !w.archived && pick(w)).reduce((s, w) => s + (w.rubEstimate ?? 0), 0);
      res.json({
        wallets,
        projects: listProjects(db),
        categories: listCategories(db),
        partners: partnerDebts(db),
        totals: { onProviders: sum((w) => w.kind === 'provider'), onWallets: sum((w) => w.kind !== 'provider') },
        ads: adDebts(db),
        welcome: (() => {
          const debts = welcomeDebts(db);
          return { owed: debts.reduce((s, d) => s + d.remaining, 0), count: debts.length };
        })(),
        debts: debtTotals(db),
      });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/operations', (req, res) => {
    const { from, to } = monthRange(String(req.query.month ?? ''));
    res.json(listOperations(db, from, to));
  });

  app.get('/api/report', (req, res) => {
    const { from, to } = monthRange(String(req.query.month ?? ''));
    res.json(monthReport(db, from, to));
  });

  // Доход по дням месяца (?month=2026-10) или по месяцам года (?year=2026). Долги —
  // строками с expected: true; «По факту» страница их просто не складывает.
  app.get('/api/income', (req, res) => {
    const series = (from: number, to: number, by: 'day' | 'month') => [...incomeSeries(db, from, to, by), ...expectedSeries(db, from, to, by)];
    if (req.query.year !== undefined) {
      const year = Number(req.query.year);
      if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new MoneyInputError('год — от 2000 до 2100');
      res.json(series(monthRange(`${year}-01`).from, monthRange(`${year}-12`).to, 'month'));
      return;
    }
    const { from, to } = monthRange(String(req.query.month ?? ''));
    res.json(series(from, to, 'day'));
  });

  app.get('/api/year', (req, res) => {
    res.json(yearReport(db, Number(req.query.year)));
  });

  app.post('/api/operations', async (req, res, next) => {
    try {
      const b = req.body ?? {};
      const at = Number(b.at) || now();
      const base = { at, projectId: optId(b.projectId), note: String(b.note ?? '').slice(0, 500) };
      let id: number;
      switch (b.kind) {
        case 'income': {
          const w = getWallet(db, reqId(b.walletId, 'кошелёк'));
          id = addIncome(db, {
            ...base, walletId: w.id, amount: parseAmount(b.amount), categoryId: optId(b.categoryId),
            feePct: b.feePct === undefined || b.feePct === '' ? undefined : parsePct(b.feePct),
            rate: await rateFor(w.currency, b.rate),
          }, now());
          break;
        }
        case 'expense': {
          // платил партнёр — расход без кошелька, в валюте, в которой он платил
          if (b.paidBy === 'partner') {
            const currency = String(b.currency || 'RUB').trim().toUpperCase();
            id = addPartnerExpense(db, { ...base, amount: parseAmount(b.amount), currency, categoryId: optId(b.categoryId), rate: await rateFor(currency, b.rate) }, now());
            break;
          }
          const w = getWallet(db, reqId(b.walletId, 'кошелёк'));
          id = addExpense(db, { ...base, walletId: w.id, amount: parseAmount(b.amount), categoryId: optId(b.categoryId), rate: await rateFor(w.currency, b.rate) }, now());
          break;
        }
        case 'transfer': {
          const from = getWallet(db, reqId(b.walletId, 'кошелёк, откуда'));
          const to = getWallet(db, reqId(b.toWalletId, 'кошелёк, куда'));
          id = addTransfer(db, {
            ...base, fromWalletId: from.id, amount: parseAmount(b.amount), fromRate: await rateFor(from.currency, b.rate),
            toWalletId: to.id, toAmount: parseAmount(b.toAmount), toRate: await rateFor(to.currency, b.toRate),
          }, now());
          break;
        }
        case 'payout':
        case 'payin': {
          const w = getWallet(db, reqId(b.walletId, 'кошелёк'));
          const input = { ...base, walletId: w.id, amount: parseAmount(b.amount), projectId: reqId(b.projectId, 'проект'), rate: await rateFor(w.currency, b.rate) };
          id = b.kind === 'payout' ? addPayout(db, input, now()) : addPayin(db, input, now());
          break;
        }
        case 'adjust': {
          const w = getWallet(db, reqId(b.walletId, 'кошелёк'));
          id = addAdjustment(db, { at, walletId: w.id, balance: parseAmount(b.amount, { allowZero: true }), rate: await rateFor(w.currency, b.rate), note: base.note }, now());
          break;
        }
        default:
          throw new MoneyInputError('неизвестный вид операции');
      }
      res.json({ id });
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/operations/:id', (req, res) => {
    res.json({ deleted: deleteOperation(db, Number(req.params.id)) });
  });

  // --- реклама ---------------------------------------------------------------
  app.get('/api/ad-deals', (_req, res) => {
    res.json(listDeals(db));
  });

  // Отметка списком; refs и action проверяет bulkMark.
  app.post('/api/ad-deals/bulk', (req, res) => {
    const b = req.body ?? {};
    res.json(bulkMark(db, b.refs, b.action, now()));
  });

  // --- приветка ------------------------------------------------------------------
  app.get('/api/welcome', (_req, res) => {
    res.json(listWelcome(db));
  });
  app.post('/api/welcome', (req, res) => {
    res.json({ id: createWelcome(db, req.body ?? {}, now()) });
  });
  app.patch('/api/welcome/:id', (req, res) => {
    updateWelcome(db, reqId(req.params.id, 'размещение'), req.body ?? {}, now());
    res.json({ ok: true });
  });
  // покупатель сменил ссылку: счётчик заявок с нуля, цена по умолчанию — прежняя
  app.post('/api/welcome/:id/links', (req, res) => {
    res.json({ id: newWelcomeLink(db, reqId(req.params.id, 'размещение'), req.body ?? {}, now()) });
  });
  app.delete('/api/welcome-link/:id', (req, res) => {
    deleteWelcomeLink(db, reqId(req.params.id, 'ссылка'));
    res.json({ ok: true });
  });
  app.delete('/api/welcome/:id', (req, res) => {
    deleteWelcome(db, reqId(req.params.id, 'размещение'));
    res.json({ ok: true });
  });
  app.post('/api/welcome/:id/fix', (req, res) => {
    res.json(fixWelcome(db, reqId(req.params.id, 'размещение'), req.body ?? {}, now()));
  });
  app.delete('/api/welcome-fix/:id', (req, res) => {
    deleteFix(db, reqId(req.params.id, 'фиксация'));
    res.json({ ok: true });
  });
  app.post('/api/welcome-fix/:id/pay', async (req, res, next) => {
    try {
      const b = req.body ?? {};
      const w = getWallet(db, reqId(b.walletId, 'кошелёк'));
      const r = payFix(db, reqId(req.params.id, 'фиксация'), {
        walletId: w.id, amount: parseAmount(b.amount), rate: await rateFor(w.currency, b.rate), at: Number(b.at) || now(), note: b.note,
      }, now());
      res.json({ id: r.paymentId, ...r });
    } catch (err) {
      next(err);
    }
  });

  // --- партнёрка -----------------------------------------------------------------
  app.get('/api/partner', (_req, res) => {
    const w = partnerWallet(db);
    res.json(w ? { walletId: w.id, currency: w.currency, counted: partnerCounted(db, now()) } : null);
  });
  app.post('/api/partner/check', async (req, res, next) => {
    try {
      const b = req.body ?? {};
      const w = partnerWallet(db);
      if (!w) throw new MoneyInputError('нет кошелька «Партнёрка»');
      res.json(partnerCheck(db, { balance: parseAmount(b.balance, { allowZero: true }), at: Number(b.at) || now(), rate: await rateFor(w.currency, b.rate) }, now()));
    } catch (err) {
      next(err);
    }
  });

  // --- VPN ---------------------------------------------------------------------
  app.get('/api/vpn/unsorted', (_req, res) => {
    res.json(listUnsorted(db));
  });

  // Платёжка для оплат, о которой VPN-бот не сказал; refs и action проверяет resolveVpn.
  app.post('/api/vpn/resolve', async (req, res, next) => {
    try {
      const b = req.body ?? {};
      res.json(await resolveVpn(db, b.refs, b.action, fetchRate, now()));
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/vpn/skipped', (_req, res) => {
    res.json(listSkipped(db));
  });

  app.post('/api/vpn/restore', async (req, res, next) => {
    try {
      res.json(await restoreVpn(db, (req.body ?? {}).refs, fetchRate, now()));
    } catch (err) {
      next(err);
    }
  });

  // Выплаты рефоводам VPN: отмечены в аналитике, здесь проводятся расходом проекта VPN.
  app.get('/api/vpn/referrer-payouts', (_req, res) => {
    res.json(listReferrerPayouts(db, config.vpnProject));
  });

  // amount и fee — в валюте кошелька; курс — рубли выплаты ÷ отправленное, его не вписывают.
  app.post('/api/vpn/referrer-payouts/book', (req, res) => {
    const b = req.body ?? {};
    const at = Number(b.at);
    res.json(bookReferrerPayout(db, {
      ref: String(b.ref ?? ''),
      walletId: reqId(b.walletId, 'кошелёк'),
      amount: parseAmount(b.amount),
      fee: b.fee === undefined || b.fee === null || String(b.fee).trim() === '' ? 0 : parseAmount(b.fee, { allowZero: true }),
      at: Number.isFinite(at) && at > 0 ? at : now(),
      confirmRate: b.confirmRate === true,
    }, config.vpnProject, now()));
  });

  // Несколько мест одним переводом; refs и что из них оплачивается, решает payDeals.
  app.post('/api/ad-deals/pay-many', async (req, res, next) => {
    try {
      const b = req.body ?? {};
      const w = getWallet(db, reqId(b.walletId, 'кошелёк'));
      res.json(payDeals(db, b.refs, { walletId: w.id, amount: parseAmount(b.amount), rate: await rateFor(w.currency, b.rate), at: Number(b.at) || now() }, now()));
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/ad-deals/:ref/pay', async (req, res, next) => {
    try {
      const b = req.body ?? {};
      const w = getWallet(db, reqId(b.walletId, 'кошелёк'));
      const r = payDeal(db, String(req.params.ref), {
        walletId: w.id, amount: parseAmount(b.amount), rate: await rateFor(w.currency, b.rate), at: Number(b.at) || now(), note: b.note,
      }, now());
      res.json({ id: r.paymentId ?? ('opId' in r ? r.opId : null), ...r });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/ad-deals/:ref/barter', (req, res) => {
    setBarter(db, String(req.params.ref), req.body?.on !== false, now());
    res.json({ ok: true });
  });

  app.post('/api/ad-deals/:ref/waiting', (req, res) => {
    setWaiting(db, String(req.params.ref), req.body?.on !== false, now());
    res.json({ ok: true });
  });

  app.post('/api/ad-deals/:ref/person', (req, res) => {
    setDealPerson(db, String(req.params.ref), reqId(req.body?.personId, 'человек'));
    res.json({ ok: true });
  });

  // --- люди и долги по ним (debts.ts) ------------------------------------------------
  app.get('/api/people', (_req, res) => {
    res.json(personDebts(db));
  });
  app.post('/api/people', (req, res) => {
    res.json({ id: createPerson(db, req.body?.contact, now()) });
  });
  app.post('/api/people/merge', (req, res) => {
    const b = req.body ?? {};
    mergePeople(db, reqId(b.from, 'кого объединить'), reqId(b.into, 'с кем объединить'));
    res.json({ ok: true });
  });
  app.get('/api/people/:id', (req, res) => {
    res.json(personDebt(db, reqId(req.params.id, 'человек')));
  });
  app.patch('/api/people/:id', (req, res) => {
    const b = req.body ?? {};
    renamePerson(db, reqId(req.params.id, 'человек'), { name: b.name, username: b.username });
    res.json({ ok: true });
  });
  // «Оплачено» у человека: без refs — самые старые позиции первыми, с refs — выбранные
  app.post('/api/people/:id/pay', async (req, res, next) => {
    try {
      const b = req.body ?? {};
      const w = getWallet(db, reqId(b.walletId, 'кошелёк'));
      res.json(payPerson(db, reqId(req.params.id, 'человек'), {
        dir: b.dir, walletId: w.id, amount: parseAmount(b.amount), rate: await rateFor(w.currency, b.rate), at: Number(b.at) || now(),
        refs: b.refs, note: b.note,
      }, now()));
    } catch (err) {
      next(err);
    }
  });
  app.post('/api/people/:id/offset', (req, res) => {
    const b = req.body ?? {};
    const amount = b.amount === undefined || b.amount === null || b.amount === '' ? null : parseAmount(b.amount);
    res.json(offsetPerson(db, reqId(req.params.id, 'человек'), { amount, at: Number(b.at) || now(), note: b.note }, now()));
  });
  app.delete('/api/payments/:id', (req, res) => {
    res.json({ deleted: deletePayment(db, reqId(req.params.id, 'оплата')) });
  });
  // «Простить остаток»; on: false — снова ждём
  app.post('/api/debts/:ref/close', (req, res) => {
    closeDebt(db, String(req.params.ref), req.body?.on !== false, now(), req.body?.note);
    res.json({ ok: true });
  });

  // --- расчёт с партнёром проекта (VPN): кто сколько оплатил и кто кому докидывает ---------
  app.get('/api/partner-settlement', (_req, res) => {
    res.json(partnerDebts(db).map((d) => partnerSettlement(db, d.projectId)));
  });

  // --- регулярные расходы ---------------------------------------------------------------
  // Месяц и сегодня — по Москве, как всё остальное.
  const mskToday = () => new Date(now() + 3 * 3600_000).toISOString().slice(0, 10);
  app.get('/api/recurring', async (req, res, next) => {
    try {
      const month = String(req.query.month ?? mskToday().slice(0, 7));
      const list = listRecurring(db, month, mskToday());
      const items = [];
      for (const r of list) {
        const rate = r.currency === 'RUB' ? 1 : await currentRate(db, r.currency, fetchRate, now());
        items.push({ ...r, rubEstimate: rate === null ? null : Math.round(r.amount * rate) });
      }
      res.json(items);
    } catch (err) {
      next(err);
    }
  });
  app.post('/api/recurring', (req, res) => {
    res.json({ id: createRecurring(db, req.body ?? {}, now()) });
  });
  app.patch('/api/recurring/:id', (req, res) => {
    updateRecurring(db, reqId(req.params.id, 'регулярный расход'), req.body ?? {});
    res.json({ ok: true });
  });
  app.delete('/api/recurring/:id', (req, res) => {
    deleteRecurring(db, reqId(req.params.id, 'регулярный расход'));
    res.json({ ok: true });
  });
  app.post('/api/recurring/:id/pay', async (req, res, next) => {
    try {
      const b = req.body ?? {};
      const rid = reqId(req.params.id, 'регулярный расход');
      const r = listRecurring(db, mskToday().slice(0, 7), mskToday()).find((x) => x.id === rid);
      // платит партнёр — кошелька нет, сумма и курс — в валюте регулярного
      const w = r?.paidBy === 'partner' ? null : getWallet(db, reqId(b.walletId, 'кошелёк'));
      const currency = w ? w.currency : r?.currency ?? 'RUB';
      const id = payRecurring(db, rid, String(b.month ?? ''), {
        walletId: w?.id ?? null, amount: parseAmount(b.amount), rate: await rateFor(currency, b.rate), at: Number(b.at) || now(), currency,
      }, now());
      res.json({ id });
    } catch (err) {
      next(err);
    }
  });
  app.post('/api/recurring/:id/skip', (req, res) => {
    skipRecurring(db, reqId(req.params.id, 'регулярный расход'), String(req.body?.month ?? ''), req.body?.on !== false, now());
    res.json({ ok: true });
  });

  // --- виды и проекты ---------------------------------------------------------------
  app.get('/api/catalog', (_req, res) => {
    res.json(listCatalog(db));
  });
  app.post('/api/categories', (req, res) => {
    res.json({ id: createCategory(db, req.body ?? {}) });
  });
  app.patch('/api/categories/:id', (req, res) => {
    updateCategory(db, reqId(req.params.id, 'вид'), req.body ?? {});
    res.json({ ok: true });
  });
  app.post('/api/projects', (req, res) => {
    res.json({ id: createProject(db, req.body ?? {}) });
  });
  app.patch('/api/projects/:id', (req, res) => {
    updateProject(db, reqId(req.params.id, 'проект'), req.body ?? {});
    res.json({ ok: true });
  });

  app.post('/api/wallets', (req, res) => {
    const b = req.body ?? {};
    const kind = String(b.kind ?? '') as WalletKind;
    if (!WALLET_KINDS.includes(kind)) throw new MoneyInputError('неизвестный вид кошелька');
    const id = createWallet(db, { name: String(b.name ?? ''), currency: String(b.currency ?? ''), kind, feePct: b.feePct === undefined || b.feePct === '' ? 0 : parsePct(b.feePct) }, now());
    res.json({ id });
  });

  app.patch('/api/wallets/:id', (req, res) => {
    const b = req.body ?? {};
    updateWallet(db, Number(req.params.id), {
      name: b.name === undefined ? undefined : String(b.name),
      feePct: b.feePct === undefined ? undefined : parsePct(b.feePct),
      archived: b.archived === undefined ? undefined : Boolean(b.archived),
    });
    res.json({ ok: true });
  });

  app.use(express.static(PUBLIC_DIR));

  // Ошибка ввода — понятным текстом владельцу; остальное — в журнал.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof MoneyInputError) {
      // code — когда странице мало текста и нужно предложить действие (new_link)
      res.status(err.status).json(err.code ? { error: err.message, code: err.code } : { error: err.message });
      return;
    }
    console.error('[server] ошибка:', err);
    res.status(500).json({ error: 'внутренняя ошибка — смотрите журнал' });
  });

  return app;
}
