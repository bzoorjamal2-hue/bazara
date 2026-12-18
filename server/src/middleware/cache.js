// كاش بسيط في ذاكرة الخادم للصفحات العامة (قراءة فقط).
// يلغي استعلام قاعدة البيانات المتكرّر: أول طلب يملأ الكاش، والطلبات التالية
// ضمن مدة الصلاحية تُخدَم فوراً من الذاكرة (أجزاء من الثانية بدل مئات الميلي ثانية).
//
// الحدّ الأعلى للمداخل: المفتاح هو الرابط كاملاً، فكلّ نصّ بحث مختلف يصنع مدخلاً
// جديداً. بلا حدّ، ألفُ زائرٍ يبحثون بكلماتٍ مختلفة يملؤون ذاكرة الخادم حتّى ينهار
// (Render يقتل العملية عند تجاوز ذاكرة الخطّة). Map يحفظ ترتيب الإدخال، فنحذف الأقدم.
import zlib from 'zlib';

const MAX_ENTRIES = Math.max(100, Number(process.env.PUBLIC_CACHE_MAX) || 1500);
// وحدّ بالحجم كمان: خطّة Render الحالية ذاكرتها ٥١٢ ميغا، وصفحة متجر واحدة ~٢٠٠ كيلوبايت —
// ١٥٠٠ صفحة كبيرة كانت ممكن تحجز ٣٠٠ ميغا وتطفّي الخادم. السقف ٦٠ ميغا (قابل للضبط).
const MAX_BYTES = Math.max(5, Number(process.env.PUBLIC_CACHE_MB) || 60) * 1024 * 1024;
let bytes = 0;
const sizeOf = (e) => e.json.length * 2 + (e.gz ? e.gz.length : 0); // نصّ JS = بايتين للحرف تقريباً
function drop(key) {
  const e = store.get(key);
  if (!e) return;
  bytes -= sizeOf(e);
  store.delete(key);
}

const store = new Map(); // key (المسار) -> { json, gz, expires }

// طلبات متزامنة على نفس الرابط وهو غير مكاشَ (أوّل ثانية بعد انتهاء الصلاحية):
// بدل أن يضرب كلّ واحدٍ منها القاعدة، ننتظر جميعاً الأوّل ثمّ نأخذ نتيجته.
const inflight = new Map(); // key -> [[req, res, next], ...] بانتظار نفس الاستجابة

// نخزّن الاستجابة جاهزة: نصّ JSON + نسخة مضغوطة gzip. اختبار الضغط (scripts/loadtest.mjs)
// بيّن أنّ المعالج كان يصرف وقته بتحويل نفس الكائن لنصّ وضغطه من جديد مع كلّ زيارة
// (صفحة المتجر ~٢٠٠ كيلوبايت) — الآن مرّة واحدة لكلّ مدّة صلاحية، والباقي إرسال مباشر.
function remember(key, json, expires) {
  drop(key); // يُعاد إدخاله بالآخر (الأحدث)
  const gz = json.length > 1024 ? zlib.gzipSync(json, { level: 6 }) : null;
  const entry = { json, gz, expires };
  store.set(key, entry);
  bytes += sizeOf(entry);
  while (store.size > MAX_ENTRIES || bytes > MAX_BYTES) drop(store.keys().next().value);
  return entry;
}

function sendEntry(req, res, entry, tag) {
  res.set('X-Cache', tag);
  res.type('application/json; charset=utf-8');
  if (entry.gz && req.acceptsEncodings('gzip') === 'gzip') {
    res.set('Content-Encoding', 'gzip'); // compression() يرى الترويسة فلا يضغط مرّة ثانية
    res.vary('Accept-Encoding');
    res.set('Content-Length', String(entry.gz.length));
    return res.end(entry.gz);
  }
  return res.send(entry.json);
}

// كنس دوري للمنتهية — لا تبقى ذاكرة محجوزة لمداخل لن تُطلَب
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of store) if (v.expires <= now) drop(k);
}, 60 * 1000).unref();

export function cacheGet(ttlSeconds = 30) {
  const ttl = ttlSeconds * 1000;
  return (req, res, next) => {
    const key = req.originalUrl;
    const now = Date.now();
    const hit = store.get(key);
    if (hit && hit.expires > now) return sendEntry(req, res, hit, 'HIT');
    const waiting = inflight.get(key);
    if (waiting) {
      waiting.push([req, res, next]);
      return undefined;
    }
    inflight.set(key, []);
    let settled = false;
    const release = (entry) => {
      if (settled) return;
      settled = true;
      const queue = inflight.get(key) || [];
      inflight.delete(key);
      for (const [rq, r, nx] of queue) {
        if (r.headersSent) continue;
        if (entry) sendEntry(rq, r, entry, 'HIT');
        else nx(); // الأوّل ما نجح (404/خطأ) → كلّ واحد يكمل طريقه العادي
      }
    };
    // نلتقط أول استجابة JSON ناجحة (200) ونخزّنها لبقية الطلبات
    const orig = res.json.bind(res);
    res.json = (body) => {
      if (res.statusCode !== 200) { release(null); return orig(body); }
      const entry = remember(key, JSON.stringify(body), now + ttl);
      release(entry);
      return sendEntry(req, res, entry, 'MISS');
    };
    // خطأ أو إغلاق بلا json → نفكّ المنتظرين كي لا يعلقوا
    res.on('close', () => release(null));
    next();
  };
}

// تفريغ كامل للكاش — يُستدعى عند أي تعديل بيانات (منتج/متجر/ستوري...) كي لا يبقى قديماً
export function clearPublicCache() {
  store.clear();
  bytes = 0;
}

export const publicCacheSize = () => ({ entries: store.size, mb: +(bytes / 1048576).toFixed(1) });
