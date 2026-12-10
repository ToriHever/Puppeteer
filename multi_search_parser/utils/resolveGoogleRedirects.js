// Google в какой-то момент стал заворачивать часть органических ссылок в
// https://www.google.com/goto?url=<opaque-токен> вместо прямого href.
// Проверено вживую: это обычный HTTP 302-редирект на реальный адрес —
// поэтому распаковывается простым fetch, без браузера и без изменения
// самого парсинга (селекторы в google.js трогать не пришлось).
//
// Вызывается ПОСЛЕ основного цикла по запросам (когда this.results уже
// собран целиком) — см. base.js. Работает и с обычными ссылками: для них
// isGoogleGotoLink() сразу вернёт false, и элемент пропускается без сети.
//
// Устойчивость к сетевым сбоям: прогоны показали, что при burst-распаковке
// десятков URL с одного IP часть запросов падает по таймауту или с обрывом
// соединения — в выгрузке оставались обёрнутые ссылки (49 из 268 в одном
// прогоне). Поэтому на ссылку делается несколько попыток с линейным
// backoff, таймаут и параллелизм снижены, а каждая окончательная неудача
// логируется с причиной + сводка счётчиков причин (смотреть в логе панели).
// Отдельная известная причина неудач — целевые сайты с недействительной
// цепочкой сертификатов (fetch/undici такие отвергает): для них делается
// fallback на http(s).get с rejectUnauthorized:false — задача здесь только
// узнать финальный URL, доверие к соединению не требуется.

import http from 'node:http';
import https from 'node:https';

const GOTO_WRAPPER_RE = /^https?:\/\/(?:www\.)?google\.[a-z.]+\/goto\?url=/i;

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// Линейный backoff между попытками: пауза = (номер попытки) * BACKOFF_STEP_MS
const BACKOFF_STEP_MS = 1500;

// Максимум переходов при ручном следовании редиректам в TLS-relaxed fallback
const RELAXED_MAX_HOPS = 5;

export function isGoogleGotoLink(url) {
  return typeof url === 'string' && GOTO_WRAPPER_RE.test(url);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Короткая запись URL для лога — токены в середине не несут смысла
function truncateMiddle(url, max) {
  if (url.length <= max) return url;
  const half = Math.floor((max - 3) / 2);
  return `${url.slice(0, half)}...${url.slice(-half)}`;
}

// Ошибки валидации TLS у целевого сайта (undici/fetch отвергает такие)
function isTlsError(err) {
  const text = [
    err && err.code,
    err && err.message,
    err && err.cause && err.cause.code,
    err && err.cause && err.cause.message,
  ]
    .filter(Boolean)
    .join(' ');
  return /CERT|TLS|SSL/i.test(text);
}

// Человекочитаемая причина неудачи для лога
function reasonFor(error, timeoutMs) {
  if (!error) return 'без редиректа (итоговый URL совпал с исходным)';
  if (error.name === 'TimeoutError' || error.name === 'AbortError') {
    return `таймаут ${timeoutMs / 1000} с`;
  }
  const msg = error.message || String(error);
  // TypeError: fetch failed — причина в error.cause (ECONNRESET, EAI_AGAIN...)
  const cause = error.cause && (error.cause.code || error.cause.message);
  if (cause && /CERT/i.test(cause)) return `недействительный сертификат сайта (${cause})`;
  return cause ? `${msg} (${cause})` : msg;
}

// Следование редиректам без валидации сертификата — только для чтения
// итогового URL. Используется как fallback, когда fetch упёрся в TLS-ошибку.
function relaxedFollow(startUrl, timeoutMs) {
  return new Promise((resolve, reject) => {
    let current = startUrl;
    let hops = 0;
    const step = () => {
      let target;
      try {
        target = new URL(current);
      } catch (err) {
        reject(err);
        return;
      }
      const mod = target.protocol === 'http:' ? http : https;
      const req = mod.get(
        target,
        { rejectUnauthorized: false, headers: { 'User-Agent': USER_AGENT } },
        (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && hops < RELAXED_MAX_HOPS) {
            hops++;
            res.resume();
            try {
              current = new URL(res.headers.location, target).toString();
              step();
            } catch (err) {
              reject(err);
            }
            return;
          }
          res.resume();
          resolve(target.toString());
        }
      );
      req.setTimeout(timeoutMs, () => req.destroy(new Error(`таймаут ${timeoutMs / 1000} с`)));
      req.on('error', reject);
    };
    step();
  });
}

async function resolveOne(url, timeoutMs, retries) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        redirect: 'follow',
        headers: { 'User-Agent': USER_AGENT },
        signal: controller.signal,
      });
      // res.url — итоговый адрес после всех редиректов
      if (res.url && res.url !== url) {
        return { ok: true, url: res.url };
      }
      // Редиректа не случилось (Google отдал страницу вместо 302) —
      // повторим попытку ниже
      lastError = null;
    } catch (err) {
      lastError = err;
    } finally {
      clearTimeout(timer);
    }
    if (attempt < retries) await delay(BACKOFF_STEP_MS * (attempt + 1));
  }
  // Целевой сайт может иметь битую цепочку сертификатов — fetch это не
  // пропустит никак, а узнать финальный URL нам по-прежнему нужно
  if (lastError && isTlsError(lastError)) {
    try {
      const finalUrl = await relaxedFollow(url, timeoutMs);
      if (finalUrl && finalUrl !== url) {
        return { ok: true, url: finalUrl, viaRelaxedTls: true };
      }
    } catch (err) {
      lastError = err;
    }
  }
  return { ok: false, url, error: lastError };
}

// Простой пул с ограничением параллелизма — без внешних зависимостей
async function mapWithConcurrency(items, limit, worker) {
  let index = 0;
  async function run() {
    while (index < items.length) {
      const current = index++;
      await worker(items[current], current);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
}

/**
 * Резолвит обёрнутые google.com/goto?url=... ссылки в массиве результатов
 * поиска — мутирует поле url на месте у совпавших элементов (исходное
 * значение сохраняется в originalUrl). Ничего не делает, если обёрнутых
 * ссылок нет — безопасно вызывать после любого движка (Yandex такие
 * ссылки не отдаёт, isGoogleGotoLink просто вернёт false для всех).
 *
 * На ссылку делается до (retries + 1) попыток; при окончательной неудаче
 * элемент остаётся с исходной обёрнутой ссылкой (строка не теряется), а
 * причина попадает в лог + в сводку счётчиков причин.
 *
 * @param {Array<{url: string}>} results
 * @param {{concurrency?: number, timeoutMs?: number, retries?: number}} [options]
 * @returns {Promise<{resolved: number, failed: number}>}
 */
export async function resolveGoogleGotoLinksInResults(
  results,
  { concurrency = 4, timeoutMs = 20000, retries = 2 } = {}
) {
  const wrapped = results.filter((r) => isGoogleGotoLink(r.url));
  if (wrapped.length === 0) return { resolved: 0, failed: 0 };

  console.log(`\n🔗 Обнаружено обёрнутых ссылок google.com/goto?url=...: ${wrapped.length} — распаковываю...`);
  console.log(
    `   (параллелизм: ${concurrency}, таймаут: ${timeoutMs / 1000} с, попыток на ссылку: ${retries + 1})`
  );

  const cache = new Map(); // обёрнутый url -> { ok, url, error?, viaRelaxedTls? }
  let resolved = 0;
  let relaxedCount = 0;

  await mapWithConcurrency(wrapped, concurrency, async (item) => {
    if (!cache.has(item.url)) {
      cache.set(item.url, await resolveOne(item.url, timeoutMs, retries));
    }
    const outcome = cache.get(item.url);
    if (outcome.ok) {
      item.originalUrl = item.url;
      item.url = outcome.url;
      resolved++;
    }
  });

  const failed = wrapped.filter((r) => isGoogleGotoLink(r.url)).length;
  relaxedCount = [...cache.values()].filter((o) => o.ok && o.viaRelaxedTls).length;

  if (failed > 0) {
    console.log(`   ✗ Не удалось распаковать: ${failed} (причины по уникальным URL):`);
    const reasonCounts = new Map();
    for (const [orig, outcome] of cache) {
      if (outcome.ok) continue;
      const reason = reasonFor(outcome.error, timeoutMs);
      reasonCounts.set(reason, (reasonCounts.get(reason) || 0) + 1);
      console.log(`     • ${truncateMiddle(orig, 90)} — ${reason}`);
    }
    const summary = [...reasonCounts.entries()].map(([r, n]) => `${r}: ${n}`).join('; ');
    console.log(`   Сводка причин — ${summary}`);
  }

  console.log(
    `   ✓ Распаковано: ${resolved}` +
      (relaxedCount ? ` (из них ${relaxedCount} — через TLS-relaxed fallback)` : '') +
      (failed ? `, не удалось: ${failed}` : '') +
      '\n'
  );
  return { resolved, failed };
}
