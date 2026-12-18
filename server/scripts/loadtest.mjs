// اختبار ضغط: N مستخدم وهمي يتصفّحون الموقع بنفس الوقت — بلا أيّ مكتبة إضافية.
//
// التشغيل (على خادم محلي أو نسخة تجريبية — مش على الموقع الحقيقي بدون قرار واعي):
//   node scripts/loadtest.mjs --url http://localhost:4555 --users 1000 --seconds 60
//
// كلّ مستخدم وهمي يعيد هذا المسار: الرئيسية ← متجر ← قطعة ← بحث ← تتبّع طلب،
// مع استراحة قصيرة عشوائية (مثل إنسان حقيقي). بالآخر يطبع: عدد الطلبات بالثانية،
// زمن الاستجابة (p50/p95/p99)، والأخطاء حسب النوع — لكلّ مسار لحاله، فيبيّن وين بيتعطّل.
const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, arr) => (v.startsWith('--') ? [...a, [v.slice(2), arr[i + 1]]] : a), []));
const BASE = (args.url || 'http://localhost:4555').replace(/\/$/, '');
const USERS = Number(args.users || 1000);
const SECONDS = Number(args.seconds || 60);
const RAMP = Number(args.ramp || 10); // ثواني لتصعيد المستخدمين تدريجياً
const THINK = Number(args.think ?? 1000); // استراحة المستخدم بين الصفحات (ملّي ثانية، عشوائية حتى هذا الحدّ)
const HEADERS = { origin: args.origin || 'http://localhost:5173', 'user-agent': 'bazara-loadtest' };

const stats = new Map(); // route -> { lat: [], codes: {} }
const rec = (route, ms, code) => {
  let s = stats.get(route);
  if (!s) stats.set(route, (s = { lat: [], codes: {} }));
  s.lat.push(ms);
  s.codes[code] = (s.codes[code] || 0) + 1;
};

async function hit(route, path, ip, body) {
  const t0 = performance.now();
  try {
    const post = body !== undefined;
    // كلّ مستخدم وهمي بعنوان IP مختلف (عبر X-Forwarded-For) — مثل زوّار حقيقيين،
    // وإلّا حدّ الطلبات (rate limit) بيوقفهم كلّهم كأنّهم شخص واحد
    const headers = { ...HEADERS, 'x-forwarded-for': ip };
    if (post) Object.assign(headers, { 'content-type': 'application/json', cookie: 'csrfToken=lt', 'x-csrf-token': 'lt' });
    const r = await fetch(BASE + path, { method: post ? 'POST' : 'GET', headers, body: post ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) });
    // الزمن = حتّى وصول آخر بايت. تحليل JSON فقط عند الحاجة (أوّل الجولات لجمع الروابط) —
    // المولّد نفسه يشتغل على نفس الجهاز، وتحليل ٢٠٠ كيلوبايت مع كلّ طلب كان يبطّئه هو لا الخادم
    const buf = await r.arrayBuffer();
    rec(route, performance.now() - t0, r.status);
    if (!need(route)) return null;
    try { return JSON.parse(Buffer.from(buf).toString('utf8')); } catch { return null; }
  } catch (e) {
    rec(route, performance.now() - t0, e.name === 'TimeoutError' ? 'timeout' : 'neterr');
    return null;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pick = (a) => a[Math.floor(Math.random() * a.length)];
const WORDS = ['فستان', 'عباية', 'حذاء', 'شنطة', 'طقم', 'سهرة', 'اسود', 'احمر', 'dress', 'abaya'];

let slugs = [];
const need = (route) => (route === 'home' && !slugs.length) || (route === 'store' && productIds.length < 2000);
let productIds = [];
const deadline = Date.now() + (SECONDS + RAMP) * 1000;

async function user(i) {
  const ip = `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;
  const hit_ = hit;
  const hit2 = (r, p, b) => hit_(r, p, ip, b);
  while (Date.now() < deadline) {
    const home = await hit2('home', '/api/public/home');
    if (!slugs.length && home?.stores) slugs = home.stores.map((s) => s.slug).filter(Boolean);
    await sleep(Math.random() * THINK);
    const slug = slugs.length ? pick(slugs) : 's1';
    const store = await hit2('store', `/api/public/store/${slug}`);
    const ids = (store?.products || []).map((p) => p.id);
    if (ids.length && productIds.length < 2000) productIds.push(...ids.slice(0, 20));
    await sleep(Math.random() * THINK);
    if (productIds.length) await hit2('product', `/api/public/product/${pick(productIds)}`);
    await sleep(Math.random() * THINK);
    // بحث بكلمة + رقم عشوائي: يمثّل تنوّع البحث الحقيقي (ويختبر الكاش بمفاتيح كثيرة)
    await hit2('search', `/api/public/search?q=${encodeURIComponent(pick(WORDS) + (Math.random() < 0.5 ? '' : ' ' + Math.floor(Math.random() * 300)))}`);
    await sleep(Math.random() * THINK);
    await hit2('track', '/api/public/track', { phone: `059${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}` });
    await sleep(Math.random() * THINK);
  }
}

const pct = (arr, p) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor((p / 100) * arr.length))] : 0);
const started = Date.now();
console.log(`⏳ ${USERS} مستخدم وهمي على ${BASE} لمدّة ${SECONDS}ث (+${RAMP}ث تصعيد)…`);
const tasks = [];
for (let i = 0; i < USERS; i++) {
  tasks.push(sleep((i / USERS) * RAMP * 1000).then(() => user(i)));
}
const ticker = setInterval(() => {
  let n = 0; for (const s of stats.values()) n += s.lat.length;
  process.stdout.write(`\r  ${Math.round((Date.now() - started) / 1000)}ث · ${n} طلب`);
}, 2000);
await Promise.all(tasks);
clearInterval(ticker);
const secs = (Date.now() - started) / 1000;
console.log('\n');
let total = 0; let bad = 0;
const rows = [];
for (const [route, s] of stats) {
  s.lat.sort((a, b) => a - b);
  const n = s.lat.length; total += n;
  const errs = Object.entries(s.codes).filter(([c]) => c !== '200').reduce((a, [, v]) => a + v, 0);
  bad += errs;
  rows.push({ route, req: n, 'rps': +(n / secs).toFixed(1), p50: Math.round(pct(s.lat, 50)), p95: Math.round(pct(s.lat, 95)), p99: Math.round(pct(s.lat, 99)), max: Math.round(s.lat[n - 1] || 0), errors: errs, codes: JSON.stringify(s.codes) });
}
console.table(rows);
console.log(`المجموع: ${total} طلب · ${(total / secs).toFixed(1)} طلب/ث · أخطاء ${bad} (${((bad / Math.max(1, total)) * 100).toFixed(1)}%)`);
