/**
 * Настройки из окружения. Проверяются один раз при старте: о пустом токене бота
 * лучше узнать сразу, чем когда не получится войти.
 */
import 'dotenv/config';

export interface Config {
  port: number;
  dbPath: string;
  botToken: string;
  botUsername: string;
  ownerIds: string[];
  /** опрашивать ли бота (getUpdates); на ноутбуке выключают, пока бота опрашивает сервер */
  botPolling: boolean;
  /** час по Москве для напоминания о долгах рекламы; null — выключено */
  reminderHour: number | null;
  /** адрес страницы для кнопки в боте; null — без кнопки */
  publicUrl: string | null;
  /** импорт оплат привата; null — выключен */
  botprivat: { url: string; key: string; since: number } | null;
  /** сделки рекламы из tg-analytics; null — выключены */
  analytics: { url: string; key: string; since: number } | null;
  /** имя проекта VPN в tg-analytics — оплаты VPN оттуда; null — выключены */
  vpnProject: string | null;
  /** ключ, по которому tg-analytics забирает оплату своих сделок (GET /feed/ad-payments); null — выдачи нет */
  feedKey: string | null;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const problems: string[] = [];
  const port = Number(env.PORT || 30010);
  if (!Number.isInteger(port) || port <= 0) problems.push('PORT — не число');

  const botToken = (env.BOT_TOKEN ?? '').trim();
  if (!/^\d+:[\w-]{30,}$/.test(botToken)) problems.push('BOT_TOKEN — нужен токен бота из @BotFather');
  const botUsername = (env.BOT_USERNAME ?? '').trim().replace(/^@/, '');
  if (!/^\w{5,}$/.test(botUsername)) problems.push('BOT_USERNAME — имя бота без @');
  const ownerIds = (env.OWNER_TG_IDS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!ownerIds.length || ownerIds.some((id) => !/^\d+$/.test(id))) problems.push('OWNER_TG_IDS — Telegram ID владельца, цифрами');
  // Бота опрашивает один процесс: второй получает 409. Dev-сервер на ноутбуке с
  // тем же токеном запускают с BOT_POLLING=off, пока бот живёт на сервере.
  const polling = (env.BOT_POLLING ?? '').trim().toLowerCase();
  if (polling && !['0', 'off', '1', 'on'].includes(polling)) problems.push('BOT_POLLING — on или off');
  const botPolling = polling !== '0' && polling !== 'off';
  const hour = (env.REMINDER_HOUR ?? '').trim().toLowerCase();
  let reminderHour: number | null = 10;
  if (hour === 'off') reminderHour = null;
  else if (hour) {
    reminderHour = /^\d{1,2}$/.test(hour) ? Number(hour) : -1;
    if (reminderHour < 0 || reminderHour > 23) problems.push('REMINDER_HOUR — час по Москве от 0 до 23 или off');
  }
  // кнопка в Telegram открывается только по https
  const publicUrl = (env.PUBLIC_URL ?? '').trim().replace(/\/+$/, '') || null;
  if (publicUrl && !/^https:\/\/[^\s/]+(\/\S*)?$/.test(publicUrl)) problems.push('PUBLIC_URL — адрес страницы с https://, например https://dengi.routaterm.icu');

  // Импорт оплат привата и сделок рекламы: адрес сервиса, его ключ и с какой
  // даты брать. Дата обязательна — на неё же вносятся начальные остатки.
  const since = () => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((env.IMPORT_SINCE ?? '').trim());
    if (!m) {
      if (!problems.some((p) => p.startsWith('IMPORT_SINCE'))) problems.push('IMPORT_SINCE — с какой даты брать оплаты и сделки, ГГГГ-ММ-ДД');
      return null;
    }
    // полночь по Москве
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - 3 * 3600_000;
  };
  const source = (urlVar: string, keyVar: string, what: string, keyWhat: string) => {
    const url = (env[urlVar] ?? '').trim().replace(/\/$/, '');
    const key = (env[keyVar] ?? '').trim();
    if (!url && !key) return null;
    if (!/^https?:\/\//.test(url)) problems.push(`${urlVar} — адрес ${what}`);
    if (key.length < 32) problems.push(`${keyVar} — ${keyWhat} (32+ знаков)`);
    const from = since();
    return from === null ? null : { url, key, since: from };
  };
  const botprivat = source('BOTPRIVAT_URL', 'BOTPRIVAT_KEY', 'ботприватa, например http://127.0.0.1:30003', 'его FINANCE_API_KEY');
  const analytics = source('ANALYTICS_URL', 'ANALYTICS_KEY', 'tg-analytics, например http://127.0.0.1:3000', 'его FINANCE_KEY');

  // Оплаты VPN берутся из той же аналитики тем же ключом — нужно только имя проекта.
  const vpnProject = (env.VPN_PROJECT ?? '').trim() || null;
  if (vpnProject && !(env.ANALYTICS_URL ?? '').trim()) problems.push('VPN_PROJECT — оплаты VPN берутся из tg-analytics: заполните ANALYTICS_URL и ANALYTICS_KEY');

  // Обратный ключ: с ним аналитика читает, оплачены ли её сделки. Свой, не
  // ANALYTICS_KEY: тот открывает аналитику для «Денег», этот — «Деньги» для неё.
  const feedKey = (env.ANALYTICS_FEED_KEY ?? '').trim() || null;
  if (feedKey && feedKey.length < 32) problems.push('ANALYTICS_FEED_KEY — ключ для tg-analytics (32+ знаков; сгенерировать: openssl rand -hex 32)');

  if (problems.length) throw new Error(`Настройки не заполнены:\n- ${problems.join('\n- ')}`);
  return { port, dbPath: env.DB_PATH || './data/finance.db', botToken, botUsername, ownerIds, botPolling, reminderHour, publicUrl, botprivat, analytics, vpnProject, feedKey };
}
