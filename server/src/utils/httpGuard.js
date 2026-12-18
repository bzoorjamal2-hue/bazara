// حارس كلّ اتصال خارجي (fetch) بالخادم — يُحمَّل أوّل شيء في index.js.
//
// ١) مهلة (Timeout): بلا مهلة، خدمةٌ خارجية بطيئة (شركة توصيل، Meta، بوّابة دفع)
//    تُبقي الطلب معلّقاً دقائق، وكلّ طلبٍ معلّق يحجز ذاكرة واتصالاً — فتنهار
//    بقيّة الموقع معها. الآن أيّ طلب بلا مهلةٍ خاصّة يُقطع بعد FETCH_TIMEOUT_MS.
// ٢) إعادة محاولة (Retry): للطلبات الآمنة تكرارُها فقط (GET/HEAD، ورفع/حذف R2
//    لأنّه بنفس المفتاح). خطأ شبكة أو 429/502/503/504 → محاولتان إضافيّتان
//    بانتظارٍ متصاعد. الدفع وإنشاء الشحنات (POST) لا تتكرّر أبداً كي لا تتضاعف.
// ٣) قاطع دائرة (Circuit breaker): خدمةٌ فشلت ٥ مرّات متتالية تُعتبر واقفة ٣٠
//    ثانية؛ الطلبات إليها تفشل فوراً بدل انتظار المهلة كلّ مرّة. الكود المستدعي
//    يلتقط الخطأ أصلاً ويكمل بدونها (البريد، المزامنة، المساعِدة...) — فيظلّ
//    الموقع شغّالاً ولا يتراكم عليه انتظار.
//
// من يمرّر signal خاصّاً به (مثل طلبات الذكاء الاصطناعي) يحتفظ بمهلته هو.

const origFetch = globalThis.fetch;
const DEFAULT_MS = Math.max(2000, Number(process.env.FETCH_TIMEOUT_MS) || 20000);
const SLOW_HOSTS = [/\.r2\.cloudflarestorage\.com$/i, /^media\.bazarastore\.site$/i]; // ملفّات كبيرة (فيديو)
const SLOW_MS = 5 * 60 * 1000;
const RETRY_STATUS = new Set([429, 502, 503, 504]);
const TRIP_AFTER = 5;
const OPEN_MS = 30 * 1000;

const breakers = new Map(); // host -> { fails, openUntil }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function hostOf(input) {
  try {
    return new URL(typeof input === 'string' ? input : input.url || String(input)).host;
  } catch {
    return '';
  }
}

function replayable(method, body) {
  if (method === 'GET' || method === 'HEAD') return true;
  if (method !== 'PUT' && method !== 'DELETE') return false;
  // جسم يمكن إرساله مرّة ثانية (لا stream يُستهلك)
  return body == null || typeof body === 'string' || Buffer.isBuffer(body) || body instanceof Uint8Array;
}

function noteResult(host, ok) {
  const b = breakers.get(host) || { fails: 0, openUntil: 0 };
  if (ok) { b.fails = 0; b.openUntil = 0; }
  else if (++b.fails >= TRIP_AFTER) {
    b.openUntil = Date.now() + OPEN_MS;
    if (b.fails === TRIP_AFTER) console.error(`⚠️ خدمة خارجية متوقّفة مؤقّتاً: ${host} — نكمل بدونها ${OPEN_MS / 1000} ثانية`);
  }
  breakers.set(host, b);
}

async function guardedFetch(input, init = {}) {
  const host = hostOf(input);
  const method = String(init.method || input?.method || 'GET').toUpperCase();
  const b = breakers.get(host);
  if (b && b.openUntil > Date.now()) {
    const e = new Error(`الخدمة ${host} متوقّفة مؤقّتاً`);
    e.code = 'CIRCUIT_OPEN';
    throw e;
  }
  const attempts = replayable(method, init.body) ? 3 : 1;
  const ms = SLOW_HOSTS.some((re) => re.test(host)) ? SLOW_MS : DEFAULT_MS;
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    const signal = init.signal || AbortSignal.timeout(ms);
    try {
      const res = await origFetch(input, { ...init, signal });
      const bad = res.status >= 500 || res.status === 429;
      if (bad && RETRY_STATUS.has(res.status) && i < attempts - 1) {
        res.body?.cancel?.().catch(() => {});
        await sleep(300 * 2 ** i + Math.random() * 200);
        continue;
      }
      noteResult(host, !bad);
      return res;
    } catch (err) {
      lastErr = err;
      if (init.signal?.aborted) break; // المستدعي ألغى بنفسه — لا نعيد
      if (err?.name === 'TimeoutError' && i >= 1) break; // مهلتان كفاية — لا نُطيل الانتظار أكثر
      if (i < attempts - 1) await sleep(300 * 2 ** i + Math.random() * 200);
    }
  }
  noteResult(host, false);
  throw lastErr;
}

if (origFetch && !origFetch.__bzGuard) {
  guardedFetch.__bzGuard = true;
  globalThis.fetch = guardedFetch;
}

// لصفحة فحص الصحّة: أيّ خدمات خارجية متوقّفة الآن
export function openCircuits() {
  const now = Date.now();
  return [...breakers].filter(([, v]) => v.openUntil > now).map(([h]) => h);
}
