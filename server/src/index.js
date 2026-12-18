import 'dotenv/config'; // المتغيّرات أوّلاً (لـ Sentry محلياً)
import './instrument.js'; // أوّلاً: مراقبة الأخطاء (Sentry) قبل أيّ شيء
import './utils/httpGuard.js'; // مهلة + إعادة محاولة + قاطع دائرة لكلّ اتصال خارجي
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import compression from 'compression';
import morgan from 'morgan';
import dotenv from 'dotenv';
import pool from './config/db.js';

import authRoutes from './routes/auth.routes.js';
import storeRoutes from './routes/store.routes.js';
import productRoutes from './routes/product.routes.js';
import publicRoutes from './routes/public.routes.js';
import subscriptionRoutes from './routes/subscription.routes.js';
import orderRoutes from './routes/order.routes.js';
import couponRoutes from './routes/coupon.routes.js';
import financeRoutes from './routes/finance.routes.js';
import stockRequestRoutes from './routes/stockRequest.routes.js';
import referralRoutes from './routes/referral.routes.js';
import pushRoutes from './routes/push.routes.js';
import notificationRoutes from './routes/notification.routes.js';
import storyRoutes from './routes/story.routes.js';
import siteRoutes from './routes/site.routes.js';
import opostRoutes from './routes/opost.routes.js';
import { syncAllConnectedStores } from './controllers/opost.controller.js';
import { notifyAbandonedCheckouts } from './controllers/abandoned.controller.js';
import { sendWeeklyReports } from './utils/weeklyReport.js';
import { cleanupOldData } from './utils/cleanup.js';
import epsRoutes from './routes/eps.routes.js';
import { epsWebhook, syncAllEpsStores } from './controllers/eps.controller.js';
import goboxRoutes from './routes/gobox.routes.js';
import { goboxWebhook, syncAllGoboxStores } from './controllers/gobox.controller.js';
import instagramRoutes from './routes/instagram.routes.js';
import botRoutes from './routes/bot.routes.js';
import adsRoutes from './routes/ads.routes.js';
import printRoutes from './routes/print.routes.js';
import mediaRoutes from './routes/media.routes.js';
import { resumePending } from './utils/mediaWorker.js';
import { r2Enabled } from './utils/r2.js';
import { recomputeDepartments } from './utils/department.js';
import { verifyWebhook, receiveWebhook, igLoginRedirect, igCallback, igChoose } from './controllers/instagram.controller.js';
import { refreshPageFields } from './config/instagram.js';
import { decrypt } from './config/opost.js';
import { paytabsCallback } from './controllers/order.controller.js';
import { subscriptionPaytabsCallback } from './controllers/subscription.controller.js';
import { robots, sitemap, indexNowKey, shareProduct, shareStore, shareStory } from './controllers/seo.controller.js';
import { issueCsrfToken, verifyCsrf, getCsrfToken } from './middleware/csrf.js';
import { notFound, errorHandler } from './middleware/errorHandler.js';
import { openCircuits } from './utils/httpGuard.js';
import { publicCacheSize } from './middleware/cache.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

dotenv.config();

// حرّاس انهيار — يمنعان أي خطأ غير ملتقَط (مهمة خلفية/webhook/رفض وعد) من قتل
// العملية كلها (Exited with status 1) وإسقاط كل الطلبات الجارية (مثل حفظ الإعدادات).
// نسجّل الخطأ ونُبقي الخادم حيّاً — استقرار أهم بكثير من الخروج على خطأ عابر.
process.on('unhandledRejection', (reason) => {
  console.error('⚠️ unhandledRejection (تم تجاهله للإبقاء على الخادم):', reason);
});
process.on('uncaughtException', (err) => {
  console.error('⚠️ uncaughtException (تم تجاهله للإبقاء على الخادم):', err);
});

const app = express();
const PORT = process.env.PORT || 5000;

// الثقة بالبروكسي (مطلوبة على Render/Railway لتعمل secure cookies و rate limit)
app.set('trust proxy', 1);

// ضغط الاستجابات (gzip) — يصغّر JSON/HTML كثيراً فتصل أسرع
app.use(compression());

// رؤوس أمان HTTP
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    contentSecurityPolicy: false, // الواجهة منفصلة؛ نترك CSP لمضيف الواجهة
  })
);

// CORS مع دعم الكوكيز
const allowedOrigins = (process.env.CLIENT_URL || 'http://localhost:5173')
  .split(',')
  .map((s) => s.trim());

app.use(
  cors({
    origin: (origin, cb) => {
      // نسمح بالطلبات بدون origin (مثل أدوات الخادم) وبالأصول المسموحة
      if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
      // 403 لا 500: موقع غريب أو بوت — مش عطل بالخادم (وما بيعبّي Sentry بإزعاج)
      const e = new Error('Not allowed by CORS');
      e.status = 403;
      return cb(e);
    },
    credentials: true,
  })
);

// نحتفظ بالجسم الخام لِـ webhook إنستغرام فقط — للتحقق من توقيع Meta (HMAC).
// نحصره بمسار الـ webhook حتى لا نضاعف ذاكرة كل طلب JSON عادي.
app.use(express.json({
  limit: '12mb', // يتسع لصور مرفوعة (base64) بعد التصغير
  verify: (req, _res, buf) => {
    if (req.originalUrl === '/api/instagram/webhook') req.rawBody = buf;
  },
}));
app.use(cookieParser());
if (process.env.NODE_ENV !== 'production') app.use(morgan('dev'));

// تقييد عام لكل الطلبات.
//
// كان الحدُّ ٣٠٠ لكلِّ عنوانٍ في ربعِ ساعة، وهو يكفي زائراً يتصفّح. لكنّ لوحةَ
// التاجرةِ تسألُ الخادمَ بانتظام: صندوقُ رسائلِ إنستغرام يتحدّثُ كلَّ ثوانٍ لتصلَ
// الرسالةُ وهي تنظر. فكانت اللوحةُ تبلغُ الحدَّ بعد دقائقَ من فتحِ محادثة، ثمّ يردُّ
// الخادمُ ٤٢٩ على **كلِّ** طلبٍ حتّى تنتهي النافذة — فيبدو التطبيقُ معطّلاً بلا سبب.
//
// فصار الحدُّ حدَّين: زائرٌ بلا جلسةٍ كما كان، وصاحبةُ جلسةٍ أوسعُ بما يسمحُ
// بالتحديثِ المنتظمِ ولا يسمحُ بإساءةٍ (نحوَ طلبٍ ونصفٍ في الثانية).
const hasSession = (req) => Boolean(req.cookies?.token || req.headers.authorization);
app.use(
  rateLimit({
    windowMs: 15 * 60 * 1000,
    max: (req) => (hasSession(req) ? 1500 : 300),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'طلبات كثيرة جداً. حاول لاحقاً.' },
  })
);

// إصدار توكن CSRF ثم التحقق منه في الطلبات المعدِّلة
app.use(issueCsrfToken);
// webhook تحديثات شحنات EPS (LogesTechs) — يأتي من خوادمهم فلا كوكي/CSRF لديه،
// لذلك يُسجَّل قبل فحص CSRF. آمن: يطابق بالباركود فقط ولا يكشف بيانات.
app.post('/api/eps/webhook', epsWebhook);
// webhook تحديثات شحنات gobox (نفس نظام LogesTechs) — قبل CSRF أيضاً، يطابق بالباركود فقط.
app.post('/api/gobox/webhook', goboxWebhook);
// webhook رسائل إنستغرام — يأتي من خوادم Meta (بلا كوكي/CSRF). GET للتأكيد الأولي،
// POST للأحداث. آمن: نتحقق من توقيع Meta (HMAC) داخل المعالج قبل قبول أي رسالة.
app.get('/api/instagram/login', igLoginRedirect);
app.get('/api/instagram/callback', igCallback);
app.get('/api/instagram/choose', igChoose);
app.get('/api/instagram/webhook', verifyWebhook);
app.post('/api/instagram/webhook', receiveWebhook);
// webhooks دفع Paytabs — تأتي من خوادمهم (server-to-server) فلا CSRF
app.post('/api/orders/paytabs-callback', paytabsCallback);
app.post('/api/subscription/paytabs-callback', subscriptionPaytabsCallback);
app.use('/api', verifyCsrf);

// فحص صحة الخادم + مسار توكن CSRF
// /api/health        → خفيف جداً (لفحص Render التلقائي): العملية حيّة؟ لا يلمس القاعدة،
//                       كي لا يعيد Render تشغيل الخادم كلّما تأخّرت Neon لحظة.
// /api/health/full   → للمراقبة (UptimeRobot مثلاً): يفحص القاعدة فعلاً ويعرض الحالة كاملة،
//                       ويرجع 503 إذا القاعدة لا تردّ — فيصلك تنبيه.
const BOOTED_AT = Date.now();
app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));
app.get('/api/health/full', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  const t0 = Date.now();
  let db = 'ok';
  let dbMs = null;
  try {
    await Promise.race([
      pool.query('SELECT 1'),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 5000)),
    ]);
    dbMs = Date.now() - t0;
  } catch (e) {
    db = `down: ${e.message}`.slice(0, 120);
  }
  const mem = process.memoryUsage();
  const down = openCircuits();
  res.status(db === 'ok' ? 200 : 503).json({
    status: db === 'ok' ? (down.length ? 'degraded' : 'ok') : 'down',
    db, dbMs,
    pool: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount },
    externalDown: down, // خدمات خارجية متوقّفة الآن (الموقع يكمل بدونها)
    cache: publicCacheSize(),
    memoryMB: { rss: Math.round(mem.rss / 1048576), heap: Math.round(mem.heapUsed / 1048576) },
    uptimeMin: Math.round((Date.now() - BOOTED_AT) / 60000),
    version: (process.env.RENDER_GIT_COMMIT || '').slice(0, 7) || undefined,
  });
});
app.get('/api/csrf', getCsrfToken);

// مسارات الـ API
app.use('/api/auth', authRoutes);
app.use('/api/stores', storeRoutes);
app.use('/api/products', productRoutes);
app.use('/api/public', publicRoutes);
app.use('/api/subscription', subscriptionRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/coupons', couponRoutes);
app.use('/api/finance', financeRoutes);
app.use('/api/stock-requests', stockRequestRoutes);
app.use('/api/referrals', referralRoutes);
app.use('/api/push', pushRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/stories', storyRoutes);
app.use('/api/site', siteRoutes);
app.use('/api/opost', opostRoutes);
app.use('/api/eps', epsRoutes);
app.use('/api/gobox', goboxRoutes);
app.use('/api/instagram', instagramRoutes);
app.use('/api/bot', botRoutes);
app.use('/api/ads', adsRoutes);
app.use('/api/media', mediaRoutes);
app.use('/api', printRoutes); // طباعةُ الفواتيرِ من داخلِ التطبيق (routes/print.routes.js)

// مسارات SEO (على الجذر)
app.get('/robots.txt', robots);
app.get('/sitemap.xml', sitemap);
// صفحات المشاركة بوسوم OG حقيقية (صورة المنتج/المتجر تظهر بمعاينة واتساب)
app.get('/share/product/:id', shareProduct);
app.get('/share/store/:slug', shareStore);
app.get('/share/story/:id', shareStory);
app.get('/:key([a-f0-9]+\\.txt)', indexNowKey); // ملف مفتاح IndexNow

// 404 ومعالج الأخطاء
app.use(notFound);
app.use(errorHandler);

// ترقيات تلقائية خفيفة عند الإقلاع (idempotent وفورية، بلا إعادة بناء جداول)
async function ensureColumns() {
  try {
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS banners JSONB DEFAULT '[]'::jsonb;");
    // الروابط القديمة للمتجر (تبقى شغّالة بعد تغيير رابط المتجر المخصّص)
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS old_slugs TEXT[] DEFAULT '{}';");
    // رقم واتساب شركة التوصيل (لزر "أرسل للتوصيل")
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS delivery_phone VARCHAR(40) DEFAULT '';");
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS facebook VARCHAR(200) DEFAULT '';");
    // متجر مميّز: يختاره المدير ليتصدّر «متاجر مميزة» بالرئيسية (بدل الترتيب التلقائي)
    await pool.query('ALTER TABLE stores ADD COLUMN IF NOT EXISTS featured BOOLEAN NOT NULL DEFAULT false;');
    await pool.query("ALTER TABLE products ADD COLUMN IF NOT EXISTS video_url TEXT DEFAULT '';");
    // كمية المخزون لكل مقاس (نمرة): {"38": 5, "40": 2, ...}
    await pool.query("ALTER TABLE products ADD COLUMN IF NOT EXISTS size_stock JSONB DEFAULT '{}'::jsonb;");
    // مخزون لكل لون ثم لكل نمرة: {"أسود": {"38": 3, "40": 2}, "أبيض": {"38": 1}}
    await pool.query("ALTER TABLE products ADD COLUMN IF NOT EXISTS color_stock JSONB DEFAULT '{}'::jsonb;");
    // صور لكل لون (Color Swatches): {"أسود": ["url1","url2"], ...}
    await pool.query("ALTER TABLE products ADD COLUMN IF NOT EXISTS color_images JSONB DEFAULT '{}'::jsonb;");
    // نهاية العرض (عدّاد تنازلي) — عند انتهائه يعود السعر الأصلي تلقائياً
    await pool.query("ALTER TABLE products ADD COLUMN IF NOT EXISTS sale_ends_at TIMESTAMPTZ;");
    // عدّاد المبيعات الحقيقي — يزيد عند تأكيد الطلب (دليل اجتماعي "تم بيع X قطعة")
    await pool.query("ALTER TABLE products ADD COLUMN IF NOT EXISTS sold_count INTEGER NOT NULL DEFAULT 0;");
    // مناطق التوصيل القابلة للتخصيص + شحن مجاني فوق مبلغ
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS delivery_zones JSONB DEFAULT '[]'::jsonb;");
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS free_shipping_over NUMERIC(10,2) DEFAULT 0;");
    // أسعار شرائح التوصيل القابلة للتعديل: {"wb":30,"quds":40,"dakhel":80} — تُطبَّق على قائمة المدن الموحّدة
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS delivery_tiers JSONB DEFAULT '{}'::jsonb;");
    // دليل المقاسات المخصّص لكل متجر: {"38": {"bust":88,"waist":70,"hips":94}, ...}
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS size_chart JSONB DEFAULT '{}'::jsonb;");
    // سياسة الإرجاع والتبديل (نص يظهر للزبون بصفحة المنتج)
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS return_policy TEXT DEFAULT '';");
    // شريط إعلانات علوي + عرض/كوبون ترحيبي (نافذة أول زيارة)
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS announcement VARCHAR(200) DEFAULT '';");
    await pool.query("ALTER TABLE stores ALTER COLUMN announcement TYPE VARCHAR(500);"); // عدة إعلانات (سطر لكل إعلان)
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS welcome_offer VARCHAR(300) DEFAULT '';");
    // إعلان الشريط بالإنجليزية (اختياري) — يظهر عند تحويل اللغة للإنجليزي
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS announcement_en VARCHAR(500) DEFAULT '';");
    // شعار المتجر على شريحة السلايدر الأولى. كان النصّ مكتوباً بالكود
    // («أناقة · حشمة · تميّز») فكانت كل المتاجر تعرض الجملة نفسها.
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS tagline VARCHAR(120) DEFAULT '';");
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS tagline_en VARCHAR(120) DEFAULT '';");
    // تخصيص الفئات لكل متجر: {"dress": {"image": "...", "name": "..."}, ...}
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS category_meta JSONB DEFAULT '{}'::jsonb;");
    // فئات إضافية مخصّصة لكل متجر: [{"key":"c_xxx","name":"...","image":"..."}]
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS custom_categories JSONB DEFAULT '[]'::jsonb;");
    // صورة مرفقة مع تقييم الزبون
    await pool.query("ALTER TABLE reviews ADD COLUMN IF NOT EXISTS image_url TEXT DEFAULT '';");
    // طلبات الدفع عند الاستلام (واتساب): حقول التوصيل
    await pool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS city VARCHAR(80) DEFAULT '';");
    await pool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS address TEXT DEFAULT '';");
    // القرية/المنطقة داخل المدينة — حقل مستقل يطابق "area" عند شركات التوصيل،
    // فيروح الطلب لأوبتيموس بضغطة بلا مطابقة تخمينية من العنوان الحرّ
    await pool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS area VARCHAR(80) DEFAULT '';");
    await pool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS notes TEXT DEFAULT '';");
    await pool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_fee NUMERIC(10,2) DEFAULT 0;");
    // الكوبونات: كود الخصم وقيمته المطبّقة على الطلب
    await pool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS coupon_code VARCHAR(40) DEFAULT '';");
    await pool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount NUMERIC(10,2) DEFAULT 0;");
    // هل خُصم المخزون لهذا الطلب؟ (يُخصم عند التأكيد ويُعاد عند الإلغاء)
    await pool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS stock_applied BOOLEAN NOT NULL DEFAULT false;");
    // جدول الكوبونات (كود خصم لكل متجر)
    await pool.query(`CREATE TABLE IF NOT EXISTS coupons (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      store_id UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
      code VARCHAR(40) NOT NULL,
      type VARCHAR(10) NOT NULL DEFAULT 'percent',
      value NUMERIC(10,2) NOT NULL DEFAULT 0,
      min_total NUMERIC(10,2) NOT NULL DEFAULT 0,
      max_uses INTEGER,
      used_count INTEGER NOT NULL DEFAULT 0,
      expires_at TIMESTAMPTZ,
      active BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (store_id, code)
    );`);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_coupons_store ON coupons(store_id);');
    // طلبات التنبيه عند توفّر المنتج (نمرة/لون نفد)
    await pool.query(`CREATE TABLE IF NOT EXISTS stock_requests (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      store_id UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
      product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      product_name VARCHAR(150) DEFAULT '',
      color VARCHAR(50) DEFAULT '',
      size VARCHAR(20) DEFAULT '',
      phone VARCHAR(40) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );`);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_stockreq_store ON stock_requests(store_id);');
    // طلب التوفّر بعد تحويله لطلب حقيقي (يُدار بالكامل: حالة + إرسال لشركة توصيل)
    await pool.query('ALTER TABLE stock_requests ADD COLUMN IF NOT EXISTS order_id UUID REFERENCES orders(id) ON DELETE SET NULL;');
    // بيانات الزبونة الكاملة (اسم/مدينة/عنوان) تُجمع عند الطلب فيعرفها المتجر ويحوّلها بضغطة
    await pool.query("ALTER TABLE stock_requests ADD COLUMN IF NOT EXISTS customer_name VARCHAR(100) DEFAULT '';");
    await pool.query("ALTER TABLE stock_requests ADD COLUMN IF NOT EXISTS city VARCHAR(80) DEFAULT '';");
    await pool.query("ALTER TABLE stock_requests ADD COLUMN IF NOT EXISTS address TEXT DEFAULT '';");
    // متى نبّهنا المالكة أن هذا الطلب رجع متوفّراً (تنبيه استباقي مرة واحدة عند إعادة التخزين)
    await pool.query('ALTER TABLE stock_requests ADD COLUMN IF NOT EXISTS restocked_at TIMESTAMPTZ;');
    // طلبات لم تكتمل (سلات متروكة ببيانات تواصل): صف واحد لكل (متجر، هاتف) يُحدَّث
    // مع كل تعديل، ويُحذف عند إتمام الطلب فعلياً — لمتابعة صاحب المتجر وإنقاذ البيع
    await pool.query(`CREATE TABLE IF NOT EXISTS abandoned_checkouts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      store_id UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
      name VARCHAR(100) DEFAULT '',
      phone VARCHAR(40) NOT NULL,
      city VARCHAR(80) DEFAULT '',
      address TEXT DEFAULT '',
      items JSONB NOT NULL DEFAULT '[]',
      total NUMERIC(10,2) DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (store_id, phone)
    );`);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_abandoned_store ON abandoned_checkouts(store_id);');
    // هل أُشعر المالك بهذه السلة المتروكة؟ (يُصفَّر عند تحديث الزبونة لمسودّتها)
    await pool.query('ALTER TABLE abandoned_checkouts ADD COLUMN IF NOT EXISTS notified BOOLEAN NOT NULL DEFAULT false;');
    // بكسلات التمويل لكل متجر: يموّل صاحب المتجر منتجاته بإعلانات فيسبوك/تيكتوك/جوجل
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS fb_pixel VARCHAR(40) DEFAULT '';");
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS tiktok_pixel VARCHAR(40) DEFAULT '';");
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS ga_id VARCHAR(40) DEFAULT '';");
    // نقاط الولاء: بعد كل N طلبات مؤكّدة يحصل الزبون على خصم % على طلبه التالي
    await pool.query('ALTER TABLE stores ADD COLUMN IF NOT EXISTS loyalty_every INTEGER NOT NULL DEFAULT 0;');
    await pool.query('ALTER TABLE stores ADD COLUMN IF NOT EXISTS loyalty_percent NUMERIC(5,2) NOT NULL DEFAULT 0;');
    // عرض الفلاش: خصم % على كل المتجر مؤقّتاً (حتى flash_ends_at) — إلحاح للحملات
    await pool.query('ALTER TABLE stores ADD COLUMN IF NOT EXISTS flash_percent NUMERIC(5,2) NOT NULL DEFAULT 0;');
    await pool.query('ALTER TABLE stores ADD COLUMN IF NOT EXISTS flash_ends_at TIMESTAMPTZ;');
    // نظام الإحالة: نسبة خصم الزبونة الجديدة لكل متجر + جدول أكواد الإحالة + ربط الطلب بالكود
    await pool.query('ALTER TABLE stores ADD COLUMN IF NOT EXISTS referral_percent NUMERIC(5,2) DEFAULT 0;');
    await pool.query('ALTER TABLE stores ADD COLUMN IF NOT EXISTS views INTEGER NOT NULL DEFAULT 0;');
    await pool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS referral_code VARCHAR(20) DEFAULT '';");
    // ربط شركة التوصيل أوبتيموس (Opost) — توكنات مشفّرة لكل متجر + رقم تتبّع الشحنة على الطلب
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS opost_email VARCHAR(150) DEFAULT '';");
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS opost_access_token TEXT DEFAULT '';");
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS opost_refresh_token TEXT DEFAULT '';");
    await pool.query('ALTER TABLE stores ADD COLUMN IF NOT EXISTS opost_token_expires TIMESTAMPTZ;');
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS opost_business VARCHAR(40) DEFAULT '';");
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS opost_business_address VARCHAR(40) DEFAULT '';");
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS opost_shipment_type VARCHAR(40) DEFAULT '';");
    await pool.query('ALTER TABLE stores ADD COLUMN IF NOT EXISTS opost_connected BOOLEAN NOT NULL DEFAULT false;');
    await pool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS opost_id VARCHAR(60) DEFAULT '';");
    await pool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS opost_tracking VARCHAR(120) DEFAULT '';");
    await pool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS opost_status VARCHAR(60) DEFAULT '';");
    await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS opost_sent_at TIMESTAMPTZ;');
    // ربط شركة التوصيل EPS (نظام LogesTechs) — كلمة السر مشفّرة + باركود التتبّع على الطلب
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS eps_email VARCHAR(150) DEFAULT '';");
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS eps_password TEXT DEFAULT '';");
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS eps_city VARCHAR(40) DEFAULT '';");
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS eps_address VARCHAR(300) DEFAULT '';");
    await pool.query('ALTER TABLE stores ADD COLUMN IF NOT EXISTS eps_connected BOOLEAN NOT NULL DEFAULT false;');
    await pool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS eps_id VARCHAR(60) DEFAULT '';");
    await pool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS eps_barcode VARCHAR(120) DEFAULT '';");
    await pool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS eps_status VARCHAR(80) DEFAULT '';");
    await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS eps_sent_at TIMESTAMPTZ;');
    // ربط شركة التوصيل gobox (نظام LogesTechs، company 15) — الموقع بالقرى (region+city+village)
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS gobox_email VARCHAR(150) DEFAULT '';");
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS gobox_password TEXT DEFAULT '';");
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS gobox_region VARCHAR(40) DEFAULT '';");
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS gobox_city VARCHAR(40) DEFAULT '';");
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS gobox_village VARCHAR(40) DEFAULT '';");
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS gobox_address VARCHAR(300) DEFAULT '';");
    await pool.query('ALTER TABLE stores ADD COLUMN IF NOT EXISTS gobox_connected BOOLEAN NOT NULL DEFAULT false;');
    await pool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS gobox_id VARCHAR(60) DEFAULT '';");
    await pool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS gobox_barcode VARCHAR(120) DEFAULT '';");
    await pool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS gobox_status VARCHAR(80) DEFAULT '';");
    await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS gobox_sent_at TIMESTAMPTZ;');
    await pool.query(`CREATE TABLE IF NOT EXISTS referrals (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      store_id UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
      code VARCHAR(20) NOT NULL,
      phone VARCHAR(40) NOT NULL,
      name VARCHAR(80) DEFAULT '',
      uses INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (store_id, code),
      UNIQUE (store_id, phone)
    );`);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_referrals_store ON referrals(store_id);');
    // اشتراكات إشعارات الدفع (Web Push) لكل مستخدم/جهاز
    await pool.query(`CREATE TABLE IF NOT EXISTS push_subscriptions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );`);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id);');
    // متابِعو المتجر (Web Push بلا تسجيل دخول): كل زبونة تفعّل إشعارات متجر معيّن
    // فيقدر صاحبه يبعث لها حملات (وصل جديد/خصم). مفصولة عن اشتراكات المستخدمين لأنها
    // مربوطة بالمتجر لا بحساب، وتشمل الضيوف (معظم الزباين بلا حساب).
    await pool.query(`CREATE TABLE IF NOT EXISTS store_followers (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      store_id UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
      endpoint TEXT NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (store_id, endpoint)
    );`);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_store_followers_store ON store_followers(store_id);');
    // سجلّ حملات الإشعارات لكل متجر — لعرض "آخر حملة" وعدد المُرسَل، ولتحديد فترة التهدئة
    await pool.query(`CREATE TABLE IF NOT EXISTS store_campaigns (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      store_id UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
      title TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      url TEXT NOT NULL DEFAULT '',
      sent_count INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );`);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_store_campaigns_store ON store_campaigns(store_id, created_at DESC);');
    // توكنات الأجهزة الأصلية (APNs لِـ iOS / FCM لِـ Android) — للتطبيق المغلّف بـ Capacitor
    await pool.query(`CREATE TABLE IF NOT EXISTS native_push_tokens (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token TEXT NOT NULL UNIQUE,
      platform VARCHAR(10) NOT NULL DEFAULT 'ios',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );`);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_native_push_user ON native_push_tokens(user_id);');
    // ستوريات المتجر (تختفي بعد ٢٤ ساعة) — صورة/فيديو يضيفها المالك
    await pool.query(`CREATE TABLE IF NOT EXISTS stories (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      store_id UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
      media_url TEXT NOT NULL,
      media_type VARCHAR(10) NOT NULL DEFAULT 'image',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '24 hours')
    );`);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_stories_store ON stories(store_id, expires_at);');
    // منتج مرتبط بالستوري (اطلبي الآن) + تعليق نصّي + عدّاد مشاهدات
    await pool.query('ALTER TABLE stories ADD COLUMN IF NOT EXISTS product_id UUID;');
    await pool.query("ALTER TABLE stories ADD COLUMN IF NOT EXISTS caption TEXT DEFAULT '';");
    await pool.query('ALTER TABLE stories ADD COLUMN IF NOT EXISTS views INTEGER NOT NULL DEFAULT 0;');
    // إعدادات الموقع العامة (صف واحد) — بانرات الصفحة الرئيسية يتحكّم بها المدير
    await pool.query(`CREATE TABLE IF NOT EXISTS site_settings (
      id INTEGER PRIMARY KEY DEFAULT 1,
      home_banners JSONB NOT NULL DEFAULT '[]'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT site_settings_singleton CHECK (id = 1)
    );`);
    await pool.query("INSERT INTO site_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;");
    // شريط إعلان الصفحة الرئيسية (سطر لكل رسالة) — نفس فكرة إعلان المتجر لكن للمنصّة
    await pool.query("ALTER TABLE site_settings ADD COLUMN IF NOT EXISTS announcement TEXT NOT NULL DEFAULT '';");
    await pool.query("ALTER TABLE site_settings ADD COLUMN IF NOT EXISTS announcement_en TEXT NOT NULL DEFAULT '';");
    // مجموعات تحريرية بالرئيسية (تسوّقي حسب المناسبة): عنوان + صورة + كلمة بحث
    await pool.query("ALTER TABLE site_settings ADD COLUMN IF NOT EXISTS collections JSONB NOT NULL DEFAULT '[]'::jsonb;");
    // مجموعات تحريرية لكل متجر (تسوّقي حسب المناسبة) — يحرّرها صاحب المتجر
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS collections JSONB NOT NULL DEFAULT '[]'::jsonb;");
    // لوك بوك الرئيسية: صورة إطلالة + معرّفات قطعها
    await pool.query("ALTER TABLE site_settings ADD COLUMN IF NOT EXISTS lookbook JSONB NOT NULL DEFAULT '{}'::jsonb;");
    // حسابات المنصّة الرسمية بالفوتر (يحرّرها المدير) — إنستغرام/فيسبوك بازارا
    await pool.query("ALTER TABLE site_settings ADD COLUMN IF NOT EXISTS instagram VARCHAR(200) NOT NULL DEFAULT '';");
    await pool.query("ALTER TABLE site_settings ADD COLUMN IF NOT EXISTS facebook VARCHAR(200) NOT NULL DEFAULT '';");
    // مشتركو النشرة — بريد أو رقم واتساب. لا نخزّن أكثر من وسيلة التواصل ومصدرها.
    await pool.query(`CREATE TABLE IF NOT EXISTS subscribers (
      id SERIAL PRIMARY KEY,
      contact TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL DEFAULT 'email',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );`);
    // فهارس أداء لاستعلامات العرض الأكثر تكراراً (الترتيب حسب المميّز/الأحدث) — تسرّع الصفحات العامة كلما زادت المنتجات
    await pool.query('CREATE INDEX IF NOT EXISTS idx_products_featured_created ON products(featured, created_at DESC);');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_products_created ON products(created_at DESC);');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_products_category_created ON products(category, created_at DESC);');
    // فهرس جزئي للعروض (منتجات مخفّضة فقط) — يسرّع صفحة العروض
    await pool.query('CREATE INDEX IF NOT EXISTS idx_products_offers ON products(created_at DESC) WHERE old_price IS NOT NULL AND old_price > price;');
    // ربط رسائل إنستغرام المباشرة (Instagram Messaging API) — لكل متجر حسابه:
    // معرّف حساب إنستغرام Business + الصفحة المربوطة + توكن الصفحة (مشفّر).
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS ig_user_id VARCHAR(60) DEFAULT '';");
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS ig_username VARCHAR(120) DEFAULT '';");
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS ig_page_id VARCHAR(60) DEFAULT '';");
    await pool.query("ALTER TABLE stores ADD COLUMN IF NOT EXISTS ig_access_token TEXT DEFAULT '';");
    await pool.query('ALTER TABLE stores ADD COLUMN IF NOT EXISTS ig_connected BOOLEAN NOT NULL DEFAULT false;');
    // محادثات إنستغرام: صف لكل (متجر، مُرسِل) — يحمل آخر رسالة وعدّاد غير المقروء
    // وربطاً بالطلب إن حُوّلت المحادثة لطلب. نطابق المتجر بحساب إنستغرام في الـ webhook.
    await pool.query(`CREATE TABLE IF NOT EXISTS ig_conversations (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      store_id UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
      ig_sender_id VARCHAR(60) NOT NULL,
      customer_name VARCHAR(120) DEFAULT '',
      customer_username VARCHAR(120) DEFAULT '',
      last_message TEXT DEFAULT '',
      last_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      unread INTEGER NOT NULL DEFAULT 0,
      order_id UUID REFERENCES orders(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (store_id, ig_sender_id)
    );`);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_ig_conv_store ON ig_conversations(store_id, last_at DESC);');
    // رسائل المحادثة (واردة/صادرة) — mid فريد لمنع تكرار نفس رسالة الـ webhook
    await pool.query(`CREATE TABLE IF NOT EXISTS ig_messages (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      conversation_id UUID NOT NULL REFERENCES ig_conversations(id) ON DELETE CASCADE,
      mid VARCHAR(255) UNIQUE,
      direction VARCHAR(4) NOT NULL,
      text TEXT DEFAULT '',
      attachment_url TEXT DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );`);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_ig_msg_conv ON ig_messages(conversation_id, created_at);');
    // حسابُ إنستغرام الواحد لمتجرٍ واحد. الـwebhook يبحث عن صاحب الرسالة بهذا
    // العمود مع كلّ رسالة واردة لكلّ المتاجر، فبلا فهرسٍ يمسح الجدول كلّه كلّ مرّة؛
    // وبلا تفرُّدٍ تذهب رسائل حسابٍ ربطه متجران إلى واحدٍ منهما عشوائيّاً.
    // جزئيّ على المربوطة فقط لأنّ العمود فارغ (وليس NULL) عند غير المربوطين.
    try {
      await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_stores_ig_user ON stores(ig_user_id) WHERE ig_connected = true AND ig_user_id <> '';");
    } catch (e) {
      // قاعدةٌ قديمة فيها تكرار سابق: الفهرس العاديّ يكفي للسرعة، ويبقى منعُ
      // التكرار الجديد على عاتق فحص الربط بالمتحكّم.
      console.error('⚠️ تعذّر الفهرس الفريد لحساب إنستغرام (تكرار قائم):', e.message);
      await pool.query("CREATE INDEX IF NOT EXISTS idx_stores_ig_user ON stores(ig_user_id) WHERE ig_connected = true;");
    }
  } catch (err) {
    console.error('⚠️ تعذّر تطبيق الترقيات:', err.message);
  }
}

// ترقية المحاسبة، منفصلة عن ensureColumns عمداً: تلك كتلة try واحدة، فأي جملة
// قديمة تفشل فيها تُسقط كل ما بعدها بصمت. عمود التكلفة وجدول المصاريف يقرأهما
// الكود مباشرةً، وغيابهما يُسقط قائمة الطلبات بخطأ خادم — فلا يصحّ أن يتعلّق
// وجودهما بنجاح ترقية لا علاقة لها بهما.
async function ensureAccounting() {
  const steps = [
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS cost NUMERIC(10,2);',
    // مفتاحُ منع التكرار: الطلبُ المتعثّر يُعاد إرساله من طابور المتصفّح حين
    // تعود الشبكة. ولو كان الانقطاعُ بالردّ لا بالطلب، لوصل مرّتين — فالفهرسُ
    // الفريد يجعل الثانية ترتدّ بدل أن تُسجَّل نسخةً أخرى.
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(64);',
    'CREATE UNIQUE INDEX IF NOT EXISTS orders_idem_key ON orders (idempotency_key) WHERE idempotency_key IS NOT NULL;',
    // متى بلغَ الطلبُ كلَّ مرحلة. كان الجدولُ يحفظُ الحالةَ الراهنةَ وحدَها، فصفحةُ
    // التتبّعِ تعرفُ *أين* الطلبُ ولا تعرفُ *متى* وصلَ هناك — والزبونُ يسألُ عن
    // الوقتِ لا عن الاسم. عمودٌ واحدٌ يحملُ التواريخَ كلَّها ({confirmed, shipped,
    // delivered, cancelled}) فلا نُضيفُ عموداً لكلِّ حالةٍ كلّما زادت حالة.
    // الطلباتُ القديمةُ تبقى فارغةً ويُعرَضُ عنها تاريخُ الإنشاءِ وحدَه.
    "ALTER TABLE orders ADD COLUMN IF NOT EXISTS status_at JSONB NOT NULL DEFAULT '{}'::jsonb;",
    `CREATE TABLE IF NOT EXISTS expenses (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      store_id UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
      category VARCHAR(30) NOT NULL DEFAULT 'other',
      amount NUMERIC(12,2) NOT NULL CHECK (amount >= 0),
      note VARCHAR(200) DEFAULT '',
      spent_at DATE NOT NULL DEFAULT CURRENT_DATE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );`,
    'CREATE INDEX IF NOT EXISTS idx_expenses_store_date ON expenses(store_id, spent_at DESC);',
    // تسوية التحصيل: متى استلمتِ ثمن الطلب من شركة التوصيل (NULL = ما زال عندها)
    "ALTER TABLE orders ADD COLUMN IF NOT EXISTS collected_at TIMESTAMPTZ;",
    'CREATE INDEX IF NOT EXISTS idx_orders_collected ON orders(store_id, collected_at);',
    // فئات المنتجات: العمود بدأ نوعاً مُعدّداً (men/women/kids/accessories) ثم
    // صار نصّاً حرّاً بفئات أزياء. التحويل وإعادة التعيين كانا في schema.sql
    // وحدها ولا تُنفَّذ عند الإقلاع، فبقيت منتجات بقيمٍ قديمة لا تطابق أي زرّ
    // فئة — وهو سبب اختفاء العبايات تحت زرّها.
    `DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'products' AND column_name = 'category' AND data_type <> 'text'
  ) THEN
    ALTER TABLE products ALTER COLUMN category TYPE TEXT USING category::text;
  END IF;
END $$;`,
    "ALTER TABLE products ALTER COLUMN category SET DEFAULT 'dress';",
    `UPDATE products SET category = CASE category
       WHEN 'women' THEN 'dress'
       WHEN 'men' THEN 'set'
       WHEN 'kids' THEN 'abaya'
       WHEN 'accessories' THEN 'hijab'
       ELSE category END
     WHERE category IN ('women', 'men', 'kids', 'accessories');`,
    // إشراف المدير: إخفاء منتج بسبب + سجلّ الأفعال
    "ALTER TABLE products ADD COLUMN IF NOT EXISTS hidden_at TIMESTAMPTZ;",
    "ALTER TABLE products ADD COLUMN IF NOT EXISTS hidden_reason VARCHAR(200) DEFAULT '';",
    "ALTER TABLE products ADD COLUMN IF NOT EXISTS hidden_by UUID REFERENCES users(id) ON DELETE SET NULL;",
    "CREATE INDEX IF NOT EXISTS idx_products_hidden ON products(hidden_at);",
    `CREATE TABLE IF NOT EXISTS admin_actions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id UUID REFERENCES users(id) ON DELETE SET NULL,
  admin_email VARCHAR(160) NOT NULL DEFAULT '',
  action VARCHAR(40) NOT NULL,
  target_type VARCHAR(20) NOT NULL DEFAULT '',
  target_id VARCHAR(80) NOT NULL DEFAULT '',
  target_label VARCHAR(200) NOT NULL DEFAULT '',
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);`,
    'CREATE INDEX IF NOT EXISTS idx_admin_actions_time ON admin_actions(created_at DESC);',
    // إيقاف إداريّ مؤقّت بسبب: كان البديل إمّا إيقاف الاشتراك (فيظهر «منتهٍ»
    // وتظنّ صاحبته أنّ خطأً وقع) أو حذف الحساب كلّه. لا شيء بينهما.
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ;',
    "ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_reason VARCHAR(200) DEFAULT '';",
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_by UUID REFERENCES users(id) ON DELETE SET NULL;',
    // الدخول بجوجل: ‏sub ثابتٌ لصاحب الحساب حتى لو غيّر بريده عند جوجل
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS google_id VARCHAR(64) UNIQUE;',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS facebook_id VARCHAR(64) UNIQUE;',
    // قسم المنتج (ملابس/أحذية/إكسسوارات) مشتقٌّ من فئته — انظر utils/department.js.
    // كلّ ما سبق هذا العمود ملابس، فالافتراض يصحّ للقديم بلا ترحيل.
    "ALTER TABLE products ADD COLUMN IF NOT EXISTS department VARCHAR(20) NOT NULL DEFAULT 'clothing';",
    // أقسام المتجر المفعّلة — المتاجر القائمة كلّها ملابس، والجديدة تبدأ بالثلاثة
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS departments JSONB NOT NULL DEFAULT '[\"clothing\"]'::jsonb;",
    // فئة المنصّة التي تقع تحتها القطعة (فئتها إن كانت فئة منصّة، وإلا ما رُبطت به
    // فئة التاجرة) — بها تصل القطعة إلى فئات الموقع العام. تُملأ عند الإقلاع.
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS platform_category VARCHAR(40);',
    'CREATE INDEX IF NOT EXISTS idx_products_platform_category ON products (platform_category);',
    // فئات المنصّة التي يعرّفها المدير: { extra: [{key,name,nameEn,image}], hidden: [] }
    "ALTER TABLE site_settings ADD COLUMN IF NOT EXISTS platform_categories JSONB NOT NULL DEFAULT '{}'::jsonb;",
    // محتوى صفحة الواجهة الذي يحرّره المدير — الفارغ يعني «النصّ الأصلي»
    "ALTER TABLE site_settings ADD COLUMN IF NOT EXISTS landing JSONB NOT NULL DEFAULT '{}'::jsonb;",
    // سجلّ الإشعارات. كانت الإشعارات تُرسَل دفعاً ولا تُخزَّن: يقفل الهاتف أو
    // تُمسح الإشعارة فيضيع الطلب بلا أثر، ولا سبيل لمعرفة كم إشعاراً لم يُقرأ
    // (فشارة التطبيق كانت 1 دائماً). صار لكلّ إشعار صفّ يُقرأ ويُعدّ.
    `CREATE TABLE IF NOT EXISTS notifications (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  store_id UUID,
  type VARCHAR(30) NOT NULL DEFAULT 'general',
  title VARCHAR(200) NOT NULL DEFAULT '',
  body VARCHAR(500) NOT NULL DEFAULT '',
  url VARCHAR(300) NOT NULL DEFAULT '/dashboard',
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);`,
    // الفهرس الوحيد المهم: قائمة مستخدمٍ مرتّبة زمنياً + عدّ غير المقروء
    'CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at DESC);',
    'CREATE INDEX IF NOT EXISTS idx_notifications_unread ON notifications(user_id) WHERE read_at IS NULL;',
    // وسمُ الإشعار: إشعارٌ بالوسمِ نفسِه يحلُّ محلَّ سابقِه (محادثةٌ واحدةٌ = إشعارٌ واحد)
    "ALTER TABLE notifications ADD COLUMN IF NOT EXISTS tag VARCHAR(80) NOT NULL DEFAULT '';",
    "CREATE INDEX IF NOT EXISTS idx_notifications_tag ON notifications(user_id, tag) WHERE tag <> '';",
    // متى نبضت شاشةُ المحادثةِ المفتوحةُ آخرَ مرّة — لا إشعارَ برسالةٍ تراها التاجرةُ أمامَها
    'ALTER TABLE ig_conversations ADD COLUMN IF NOT EXISTS viewing_at TIMESTAMPTZ;',
    // دفترُ أرقامِ واتساب الزبائن: المقدّمةُ (970/972) التي انفتحت عليها المحادثةُ فعلاً
    `CREATE TABLE IF NOT EXISTS customer_wa (
  store_id UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  phone_key VARCHAR(12) NOT NULL,
  wa VARCHAR(16) NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, phone_key)
);`,
    // تنظيفُ ما تراكمَ قبل الدمج: كلُّ رسالةِ إنستغرامٍ كانت إشعاراً غيرَ مقروءٍ
    // مستقلّاً، فبلغت الشارةُ الآلاف. نُبقي الأحدثَ لكلِّ محادثةٍ ونقرأُ ما سبقَه،
    // ونقرأُ إشعاراتِ المحادثاتِ التي فُتحت أصلاً (لا غيرَ مقروءٍ فيها).
    `UPDATE notifications n SET read_at = now()
      WHERE n.type = 'instagram' AND n.read_at IS NULL AND EXISTS (
        SELECT 1 FROM notifications m
         WHERE m.user_id = n.user_id AND m.type = 'instagram' AND m.url = n.url AND m.id > n.id
      );`,
    `UPDATE notifications n SET read_at = now()
       FROM ig_conversations c
      WHERE n.type = 'instagram' AND n.read_at IS NULL AND c.unread = 0
        AND n.url = '/dashboard/instagram/' || c.id::text;`,
    // Paytabs: دفع بالبطاقة اختياري لكل متجر — المالك يفعّله ويدخل بياناته
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS card_payment_enabled BOOLEAN NOT NULL DEFAULT false;",
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS paytabs_profile_id VARCHAR(40) DEFAULT '';",
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS paytabs_server_key VARCHAR(120) DEFAULT '';",
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS paytabs_region VARCHAR(10) DEFAULT 'PSE';",
    // طلبات الدفع بالبطاقة: مرجع Paytabs (tran_ref) يُحفظ مع الطلب
    "ALTER TABLE orders ADD COLUMN IF NOT EXISTS tran_ref VARCHAR(80) DEFAULT '';",
    "ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_method VARCHAR(20) DEFAULT 'cod';",
    // اشتراكات عبر Paytabs: مرجع الدفع
    "ALTER TABLE subscription_requests ADD COLUMN IF NOT EXISTS tran_ref VARCHAR(80) DEFAULT '';",
    // Split Payout: التاجرةُ تُدخلُ حسابَها البنكيَّ فقط، ونحن نسجّلُها مستفيدةً عند PayTabs.
    // فيصلُها ثمنُ طلبِها مباشرةً بلا أن تفتحَ حساباً ولا تلمسَ مفتاحاً.
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS bank_account_name VARCHAR(120) DEFAULT '';",
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS bank_name VARCHAR(80) DEFAULT '';",
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS bank_code VARCHAR(10) DEFAULT '';",
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS bank_iban VARCHAR(40) DEFAULT '';",
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS bank_swift VARCHAR(20) DEFAULT '';",
    // رقمُ المستفيدِ الذي تُعطينا إيّاه PayTabs بعدَ تسجيلِ التاجرة — تملؤه الإدارة
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS paytabs_entity_id VARCHAR(20) DEFAULT '';",
    // رمزُ الحسابِ الفرعيِّ عند Lahza (ACCT_…) — الطريقُ الفلسطينيُّ لنفسِ الغاية
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS lahza_subaccount VARCHAR(40) DEFAULT '';",
    // حالةُ التسجيل: none (لم تُدخل بياناتها) · pending (بانتظارِ PayTabs) · active
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS payout_status VARCHAR(12) NOT NULL DEFAULT 'none';",
    // صورةُ بروفايلِ الزبون كما تعطيها Meta — روابطُها موقّعةٌ وتنتهي، فالواجهةُ
    // ترجعُ إلى الحرفِ الأوّل إن سقطت الصورة.
    "ALTER TABLE ig_conversations ADD COLUMN IF NOT EXISTS customer_avatar TEXT DEFAULT '';",
    // ردُّ الزبونِ على ستوري: نحفظُ صورةَ الستوري لتظهرَ فوقَ ردِّه — بدونها يصلُ
    // «حلوة» بلا ما يقولُ على أيِّ شيءٍ قالها
    "ALTER TABLE ig_messages ADD COLUMN IF NOT EXISTS story_url TEXT DEFAULT '';",
    // ردودُ التاجرةِ الجاهزة (نصوصٌ قصيرةٌ تُرسَلُ بضغطة)
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS ig_quick_replies JSONB NOT NULL DEFAULT '[]'::jsonb;",
    // الردُّ على رسالةٍ بعينِها: نحفظُ معرّفَ المقتبَسةِ لنعرضَها فوقَ الردّ
    "ALTER TABLE ig_messages ADD COLUMN IF NOT EXISTS reply_to_mid VARCHAR(255) DEFAULT '';",
    // تفاعلُ الزبونِ أو التاجرةِ على رسالةٍ (love) — فارغٌ يعني لا تفاعل
    "ALTER TABLE ig_messages ADD COLUMN IF NOT EXISTS reaction VARCHAR(20) DEFAULT '';",
    // متى رأى الزبونُ آخرَ ما أرسلناه — منه يُحسَبُ «شوهدت» تحت الرسالة
    "ALTER TABLE ig_conversations ADD COLUMN IF NOT EXISTS seen_at TIMESTAMPTZ;",
    // نوعُ مرفقِ رسالةِ إنستغرام (image/video/audio/share…) — بدونه لا تعرفُ الواجهةُ
    // كيف تعرضُه فتكتبُ «مرفق» ورابطاً مكانَ الصورةِ نفسِها.
    "ALTER TABLE ig_messages ADD COLUMN IF NOT EXISTS attachment_type VARCHAR(20) DEFAULT '';",
    // عمولةُ المنصّةِ على الطلبِ بالنسبةِ المئويّة — صفرٌ افتراضاً (الدخلُ من الاشتراكِ لا العمولة)
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS platform_fee_percent NUMERIC(5,2) NOT NULL DEFAULT 0;",
    // تخطيطُ أقسامِ المنتجاتِ بصفحةِ المتجر: شبكةٌ تُتصفَّحُ أم رفٌّ يُسحَب.
    // المتجرُ الصغيرُ يخنقُه الرفُّ (ستُّ قطعٍ تبدو فراغاً)، والكبيرُ تخنقُه
    // الشبكةُ (صفحةٌ طولُها ثلاثةُ آلافِ بكسل) — فالخيارُ للتاجر. والافتراضُ
    // «متناوب»: الإيقاعُ القائمُ اليوم، فلا يتبدّلُ شكلُ متجرٍ بلا قرارِ صاحبِه.
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS section_layout VARCHAR(10) NOT NULL DEFAULT 'mixed';",
    // صورةُ رأسِ لوحةِ التحكّمِ ودرجِها — تختارُها التاجرةُ بنفسِها. وإن تركتها
    // فارغةً أخذنا أوّلَ بانرٍ من سلايدرِ متجرِها، فلا يبقى الرأسُ لوحاً داكناً عامّاً.
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS panel_image VARCHAR(500) NOT NULL DEFAULT '';",
    // ═══ البائعة الآلية ═══
    // تردُّ على الزبونةِ باسمِ المتجرِ حين لا تكونُ التاجرةُ على الشاشة. وكلُّ ما
    // تقولُه محسوبٌ عندنا لا عندَ النموذج: التوفّرُ من العمودِ الحيِّ، والسعرُ من
    // سُلَّمٍ لا ينزلُ تحتَ أرضيّةِ التاجرة.
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_enabled BOOLEAN NOT NULL DEFAULT false;",
    // القنواتُ التي تعملُ فيها: مساعِدةُ الموقعِ و/أو رسائلُ إنستغرام
    `ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_channels JSONB NOT NULL DEFAULT '["site"]'::jsonb;`,
    // always (دائماً) · first (أوّلُ رسالةٍ فقط) · offhours (خارجَ الدوامِ وحدَه)
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_mode VARCHAR(12) NOT NULL DEFAULT 'always';",
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_tone VARCHAR(12) NOT NULL DEFAULT 'warm';",
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_dialect VARCHAR(12) NOT NULL DEFAULT 'ps';",
    `ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_hours JSONB NOT NULL DEFAULT '{"from":"09:00","to":"21:00"}'::jsonb;`,
    // المفاصلة: مطفأةٌ افتراضاً، ولا تنزلُ إلّا لقطعةٍ وضعت لها التاجرةُ أرضيّةً.
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_haggle BOOLEAN NOT NULL DEFAULT false;",
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_haggle_steps SMALLINT NOT NULL DEFAULT 2;",
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_signature VARCHAR(120) NOT NULL DEFAULT '';",
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_notes TEXT NOT NULL DEFAULT '';",
    // المنتجُ المروَّج: تُقدّمُه البائعةُ أوّلاً وتبني عليه العرض
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_promo_product UUID;",
    // حصّةُ الشهرِ الذكيّ: تُستهلَكُ بالردودِ عبرَ مزوّدِ الذكاء، وبعدَها تعملُ
    // البائعةُ بالمحرّكِ المجّانيِّ بدلَ أن تصمت.
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_quota_used INTEGER NOT NULL DEFAULT 0;",
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_quota_month VARCHAR(7) NOT NULL DEFAULT '';",
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_replies_total INTEGER NOT NULL DEFAULT 0;",
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_handoffs_total INTEGER NOT NULL DEFAULT 0;",
    // سعرُ المفاصلة: أدنى سعرٍ تقبلُه التاجرةُ لهذه القطعة. NULL = لا مفاصلةَ عليها.
    "ALTER TABLE products ADD COLUMN IF NOT EXISTS floor_price NUMERIC(10,2);",
    // حالةُ البائعةِ داخلَ المحادثة: أَوقفَتْها التاجرةُ بردِّها · كم ردّاً آليّاً
    // متتالياً بلا بشر · وأيَّ درجةٍ من سُلَّمِ التنازلِ بلغَتْ.
    "ALTER TABLE ig_conversations ADD COLUMN IF NOT EXISTS bot_paused BOOLEAN NOT NULL DEFAULT false;",
    "ALTER TABLE ig_conversations ADD COLUMN IF NOT EXISTS bot_replies SMALLINT NOT NULL DEFAULT 0;",
    "ALTER TABLE ig_conversations ADD COLUMN IF NOT EXISTS bot_stage SMALLINT NOT NULL DEFAULT 0;",
    // الرسالةُ الصادرةُ: أَمِنَ البائعةِ الآليّةِ هي أم من يدِ التاجرة؟ الوسمُ يظهرُ
    // بالمحادثةِ فلا تظنُّ التاجرةُ أنّها كتبَتْها بنفسِها.
    "ALTER TABLE ig_messages ADD COLUMN IF NOT EXISTS ai BOOLEAN NOT NULL DEFAULT false;",
    // وضعُ التجربة: البائعةُ تردُّ على حساباتٍ بعينِها وتتجاهلُ كلَّ من سواها.
    // بلا هذا كانت أوّلُ تجربةٍ على حسابٍ حقيقيٍّ تعني أن تتكلّمَ البائعةُ مع
    // زبوناتٍ حقيقيّاتٍ قبل أن تثقَ بها التاجرةُ ولو مرّةً واحدة.
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_test_only BOOLEAN NOT NULL DEFAULT false;",
    `ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_test_accounts JSONB NOT NULL DEFAULT '[]'::jsonb;`,
    // متى سُلِّمت المحادثةُ للتاجرة. بلا هذا الوقتِ كان التسليمُ أبديّاً: تاجرةٌ لم
    // تردَّ وزبونٌ عادَ بعدَ يومٍ بموضوعٍ جديدٍ فلا يجيبُه أحدٌ إطلاقاً.
    "ALTER TABLE ig_conversations ADD COLUMN IF NOT EXISTS bot_paused_at TIMESTAMPTZ;",
    // هامشُ المفاصلة: كم شيقلاً تنزلُ البائعةُ عن سعرِ القطعةِ حين تُفاصَل. عشرةٌ
    // للمنصّةِ كلِّها، ويُحسَبُ وقتَ الردِّ فتأخذُه القطعُ الجديدةُ بلا أن يُكتَبَ فيها.
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_haggle_margin NUMERIC(10,2) NOT NULL DEFAULT 10;",
    // من أينَ جاءت هذه المحادثة: دايركت إنستغرام أم ماسنجر الصفحة. كلاهما يصلُ
    // بنفسِ الـwebhook وبنفسِ توكنِ الصفحة، لكنّ التاجرةَ تختارُ لكلٍّ منهما على
    // حدة، والردُّ يجبُ أن يعرفَ أيَّهما ليحترمَ اختيارَها.
    "ALTER TABLE ig_conversations ADD COLUMN IF NOT EXISTS channel VARCHAR(16) NOT NULL DEFAULT 'instagram';",
    // متى أرسلَتِ البائعةُ آخرَ رسالةٍ بهذه المحادثة. حارسُ «التاجرةُ على الشاشة»
    // يقيسُ عليه، فلا يحسبُ صدى رسالةِ البائعةِ نفسِها ردّاً يدويّاً من التاجرة.
    "ALTER TABLE ig_conversations ADD COLUMN IF NOT EXISTS bot_sent_at TIMESTAMPTZ;",
    // الإعلانُ الذي جاءت منه الزبونة. ميتا تُرسلُه مع أوّلِ رسالةٍ من إعلانِ
    // «راسِلنا» داخلَ حقلِ messages نفسِه (بلا اشتراكٍ جديد): عنوانُ الإعلانِ
    // وصورتُه ومعرّفُه. وكنّا نرميه، فتسألُ زبونةٌ ضغطت إعلانَ فستانٍ «كم السعر؟»
    // فتردُّ البائعةُ «أي قطعة؟» — وكأنّ المحلَّ لا يعرفُ ما أعلنَ عنه.
    "ALTER TABLE ig_conversations ADD COLUMN IF NOT EXISTS ad_ref JSONB;",
    // ═══ مصنع الإعلانات ═══
    // حملةٌ محفوظةٌ بالطابور: نصوصُها وجمهورُها وميزانيتُها و**وصفةُ** صورتِها لا
    // الصورةُ نفسُها. الصورةُ تُرسَمُ بمتصفّحِ التاجرةِ متى شاءت — فلا بايتَ يُرفَعُ
    // ولا كريدت يُصرَفُ من حسابِ الوسائطِ المحدود.
    `CREATE TABLE IF NOT EXISTS ad_campaigns (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      store_id UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
      product_id UUID REFERENCES products(id) ON DELETE SET NULL,
      name VARCHAR(160) NOT NULL DEFAULT '',
      goal VARCHAR(16) NOT NULL DEFAULT 'sales',
      status VARCHAR(12) NOT NULL DEFAULT 'draft',
      copies JSONB NOT NULL DEFAULT '[]'::jsonb,
      chosen SMALLINT NOT NULL DEFAULT 0,
      audience JSONB NOT NULL DEFAULT '{}'::jsonb,
      budget NUMERIC(10,2) NOT NULL DEFAULT 0,
      days SMALLINT NOT NULL DEFAULT 5,
      creative JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      published_at TIMESTAMPTZ
    );`,
    "CREATE INDEX IF NOT EXISTS idx_adcamp_store ON ad_campaigns(store_id, created_at DESC);",
    // معرّفاتُ ما أُنشئَ عندَ ميتا — بها نفتحُ Ads Manager ونقرأُ النتائجَ ونوقفُ الحملة.
    // وبلا حفظِها تصيرُ حملةٌ أُنشئت فعلاً يتيمةً: موجودةٌ عندَ ميتا ولا نعرفُ رقمَها.
    "ALTER TABLE ad_campaigns ADD COLUMN IF NOT EXISTS meta_account_id VARCHAR(40) DEFAULT '';",
    "ALTER TABLE ad_campaigns ADD COLUMN IF NOT EXISTS meta_campaign_id VARCHAR(40) DEFAULT '';",
    "ALTER TABLE ad_campaigns ADD COLUMN IF NOT EXISTS meta_adset_id VARCHAR(40) DEFAULT '';",
    "ALTER TABLE ad_campaigns ADD COLUMN IF NOT EXISTS meta_ad_id VARCHAR(40) DEFAULT '';",
    // PAUSED افتراضاً دائماً — الصرفُ بقرارِ التاجرةِ لا بنداءٍ من خادمِنا
    "ALTER TABLE ad_campaigns ADD COLUMN IF NOT EXISTS meta_status VARCHAR(12) NOT NULL DEFAULT '';",
    // إعداداتُ الحملةِ الأوسع (فيديو أم صورة، أماكنُ الظهور، موعدُ البدء، مقارنةُ النسخ)
    // ومعرّفاتُ كلِّ إعلاناتِها حين تُقارَنُ عدّةُ نسخٍ بمجموعةٍ واحدة
    "ALTER TABLE ad_campaigns ADD COLUMN IF NOT EXISTS settings JSONB NOT NULL DEFAULT '{}'::jsonb;",
    "ALTER TABLE ad_campaigns ADD COLUMN IF NOT EXISTS meta_ad_ids JSONB NOT NULL DEFAULT '[]'::jsonb;",
    // الحسابُ الإعلانيُّ الذي ربطَتْه التاجرةُ وعملتُه — العملةُ تُقرأُ من ميتا لا تُفترَض
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS ads_account_id VARCHAR(40) NOT NULL DEFAULT '';",
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS ads_currency VARCHAR(8) NOT NULL DEFAULT '';",
    // متى وصلَ المتجرَ آخرُ تقريرٍ أسبوعيّ — حارسُ «مرّة بالأسبوع» (utils/weeklyReport.js)
    "ALTER TABLE stores ADD COLUMN IF NOT EXISTS weekly_report_at TIMESTAMPTZ;",
    // محرّكُ الوسائط: طابورُ معالجةِ الفيديو بالقاعدةِ لا بالذاكرة — إعادةُ تشغيلِ الخادمِ
    // بمنتصفِ مهمّةٍ لا تُضيّعُها (utils/mediaWorker.js ← resumePending)
    `CREATE TABLE IF NOT EXISTS media_jobs (
      id VARCHAR(32) PRIMARY KEY,
      src_key TEXT NOT NULL,
      status VARCHAR(12) NOT NULL DEFAULT 'queued',
      error TEXT,
      user_id VARCHAR(64) NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );`,
  ];
  // كل جملة على حدة: فشل واحدة لا يمنع البقية
  for (const sql of steps) {
    try { await pool.query(sql); } catch (err) { console.error('⚠️ ترقية محاسبة:', err.message); }
  }
}

// كلُّ صفحةٍ مربوطةٍ تلحقُ بحقولِ الـwebhook الجديدة. الصفحاتُ المربوطةُ قبلَ
// إضافةِ حقلٍ تبقى على اشتراكِها القديمَ إلى الأبد، والتاجرةُ لا تعرفُ أنّ عليها
// إعادةَ الربط — فنُلحِقُها نحن مرّةً عندَ الإقلاع. ولا يُعاد الاشتراكُ إن كانت
// حقولُها كاملةً أصلاً، فلا نداءَ بلا داعٍ ولا كلفةَ على حدِّ الاستدعاءات.
async function refreshAllPageFields() {
  const r = await pool.query(
    "SELECT id, name, ig_page_id, ig_access_token FROM stores WHERE ig_connected = true AND ig_page_id <> ''"
  ).catch(() => ({ rows: [] }));
  for (const s of r.rows) {
    try {
      const token = decrypt(s.ig_access_token);
      if (!token) continue;
      const out = await refreshPageFields(s.ig_page_id, token);
      if (out.updated) console.log(`✓ حقول webhook للصفحة ${s.ig_page_id} (${s.name}): ${out.fields.join(', ')}`);
    } catch (e) {
      console.error(`⚠️ حقول webhook للصفحة ${s.ig_page_id}:`, e.message);
    }
  }
}

// ───────── فهارسُ الاستعلاماتِ الساخنة ─────────
// تُبنى CONCURRENTLY بعد الإقلاع: البناءُ العاديُّ يقفلُ الكتابةَ على الجدولِ طوالَ مدّتِه،
// وجدولُ الطلباتِ لا يُقفَل. فهرسٌ موجودٌ يُتخطّى (IF NOT EXISTS)، وفشلُ واحدٍ لا يمنعُ البقية.
// كلُّ واحدٍ هنا يقابلُ استعلاماً يجري مع كلِّ زيارةٍ أو طلب:
const HOT_INDEXES = [
  // قائمةُ طلباتِ التاجرة والإحصائيّات: «طلباتُ هذا المتجر، الأحدثُ أوّلاً»
  'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_orders_store_created ON orders (store_id, created_at DESC)',
  // تتبّعُ الطلبِ برقمِ الجوّال (صفحةٌ عامّة بلا دخول): كان يمسحُ كلَّ طلباتِ المنصّة مع كلِّ بحث
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_orders_phone9 ON orders (RIGHT(regexp_replace(customer_phone, '\\D', '', 'g'), 9))",
  // خصمُ الولاء، «زبائني»، ملفُّ الزبونة: طلباتُ رقمٍ واحدٍ داخلَ متجرٍ واحد
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_orders_store_phone9 ON orders (store_id, RIGHT(regexp_replace(customer_phone, '\\D', '', 'g'), 9))",
  // صفحةُ المتجر: قطعُه بترتيبِ العرضِ نفسِه (المميّزةُ ثمّ الأحدث)
  'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_products_store_order ON products (store_id, featured DESC, created_at DESC)',
  // الدخولُ وإنشاءُ الحساب يقارنانِ lower(email) — فهرسُ email العاديّ لا يخدمُ هذه المقارنة
  'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_users_email_lower ON users (lower(email))',
  'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_subscribers_contact_lower ON subscribers (lower(contact))',
  // «أعلميني عند التوفّر» وعدّادُ المنتظِرات بصفحةِ القطعة
  'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_stockreq_product ON stock_requests (product_id)',
  // تقييماتُ القطعةِ الأحدثُ أوّلاً (صفحةُ القطعة) — يغني عن idx_reviews_product
  'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_reviews_product_created ON reviews (product_id, created_at DESC)',
  // السلّاتُ المتروكة التي حان التذكيرُ بها
  'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_abandoned_store_updated ON abandoned_checkouts (store_id, updated_at)',
  // تنظيفُ الطلباتِ المعلّقةِ القديمة والمهامِّ المنتهية (utils/cleanup.js)
  'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_orders_status_created ON orders (status, created_at)',
  'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_notifications_created ON notifications (created_at)',
  // مكرّرٌ تماماً لقيدِ التفرّد stores_slug_key — كلُّ كتابةٍ على المتاجرِ كانت تحدّثُ فهرسين
  'DROP INDEX CONCURRENTLY IF EXISTS idx_stores_slug',
  'DROP INDEX CONCURRENTLY IF EXISTS idx_reviews_product',
];

async function ensureIndexes() {
  const LOCK = 918273646;
  let client;
  try {
    client = await pool.connect();
    const got = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK]);
    if (!got.rows[0].ok) return;
    try {
      for (const sql of HOT_INDEXES) {
        try { await client.query(sql); } catch (e) { console.error('⚠️ فهرس:', e.message, '—', sql.slice(0, 90)); }
      }
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [LOCK]);
    }
  } catch (e) {
    console.error('⚠️ الفهارس:', e.message);
  } finally {
    client?.release();
  }
}

function start() {
  app.listen(PORT, () => {
    console.log(`🚀 الخادم يعمل على المنفذ ${PORT}`);
  });
  setTimeout(() => { refreshAllPageFields().catch(() => {}); }, 20 * 1000);
  if (process.env.NODE_ENV === 'production') setTimeout(() => { ensureIndexes().catch(() => {}); }, 15 * 1000);
  // فيديو كان قيدَ المعالجةِ حين أُعيدَ تشغيلُ الخادم — يُستأنَف (محرّكُ الوسائط)
  if (r2Enabled()) setTimeout(() => { resumePending().catch(() => {}); }, 30 * 1000);
  // مزامنة خلفية لحالات الشحنات — احتياط عن الـ webhooks (هي المصدر الفوري الأساسي).
  // مهمّ لتوفير حوسبة Neon المجانية: كل تشغيلة توقظ القاعدة (Neon ينام بلا نشاط)، فكل
  // 10 دقائق كان يبقيها صاحية ~نصف الوقت ويستنزف الحد الشهري. رفعناها للافتراضي 30
  // دقيقة (قابل للضبط عبر BG_SYNC_MINUTES) — تبقى الحالات محدّثة عبر الـwebhooks لحظياً،
  // والمزامنة مجرّد شبكة أمان أندر. النتيجة: هبوط كبير في ساعات الحوسبة.
  const SYNC_MS = Math.max(5, Number(process.env.BG_SYNC_MINUTES) || 30) * 60 * 1000;
  setInterval(() => { syncAllConnectedStores().catch(() => {}); }, SYNC_MS);
  setTimeout(() => { syncAllConnectedStores().catch(() => {}); }, 45 * 1000); // تشغيلة أولى بعد الإقلاع
  setInterval(() => { syncAllEpsStores().catch(() => {}); }, SYNC_MS);
  setTimeout(() => { syncAllEpsStores().catch(() => {}); }, 60 * 1000);
  setInterval(() => { syncAllGoboxStores().catch(() => {}); }, SYNC_MS);
  setTimeout(() => { syncAllGoboxStores().catch(() => {}); }, 75 * 1000);
  // إشعار المالك عن السلات المتروكة الجديدة — أندر أيضاً لتوفير الحوسبة (تأخير مقبول)
  setInterval(() => { notifyAbandonedCheckouts().catch(() => {}); }, SYNC_MS);
  setTimeout(() => { notifyAbandonedCheckouts().catch(() => {}); }, 2 * 60 * 1000);
  // التقريرُ الأسبوعيّ للتاجرات — لا يلمسُ القاعدةَ إلّا صباحَ الأحد (utils/weeklyReport.js)
  setInterval(() => { sendWeeklyReports().catch(() => {}); }, SYNC_MS);
  setTimeout(() => { sendWeeklyReports().catch(() => {}); }, 3 * 60 * 1000);
  // تنظيف البيانات المؤقّتة القديمة (إشعارات، مهام فيديو، سلّات متروكة...) — مرّة باليوم
  if (process.env.NODE_ENV === 'production') {
    setInterval(() => { cleanupOldData().catch(() => {}); }, 24 * 60 * 60 * 1000);
    setTimeout(() => { cleanupOldData().catch(() => {}); }, 10 * 60 * 1000);
  }
}

// تنفيذ schema.sql كاملاً عند الإقلاع.
//
// ٤٠ جملة ترقية كانت تعيش في المخطّط وحده، وهو لا يُنفَّذ إلا يدوياً — فكلّما
// سبق الكودُ قاعدةَ البيانات ظهر عطبٌ صامت: سقطت قائمة الطلبات مرّةً، واختفت
// منتجات العبايات مرّةً لأن قيم الفئات القديمة لم تُعَد تعيينها. المخطّط كلّه
// إضافيّ ومحصّن (IF NOT EXISTS)، وجملته الوحيدة التي تلمس بيانات لها WHERE
// يستنفد نفسه — فإعادة تنفيذه بلا أثر، والنشر يصير يُصلح نفسه.
async function ensureSchemaFile() {
  const LOCK = 918273645; // قفل استشاري: نسختان تُقلعان معاً لا تتزاحمان على ALTER
  let client;
  try {
    client = await pool.connect();
    const got = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK]);
    if (!got.rows[0].ok) return; // نسخة أخرى تُهيّئ الآن
    try {
      const dir = path.dirname(fileURLToPath(import.meta.url));
      await client.query(fs.readFileSync(path.join(dir, 'config/schema.sql'), 'utf-8'));
      console.log('✅ المخطّط محدَّث.');
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [LOCK]);
    }
  } catch (err) {
    // لا نُسقط الخادم: متجرٌ يعمل بميزة ناقصة أفضل من متجرٍ مُطفأ
    console.error('⚠️ تعذّرت تهيئة المخطّط:', err.message);
  } finally {
    client?.release();
  }
}

// الترقية التلقائية على الإنتاج فقط (Render). محلياً نشغّل مباشرة بلا لمس قاعدة البيانات.
if (process.env.NODE_ENV === 'production') {
  // .catch إضافي: لو رجعت ensureColumns رفضاً لأي سبب نادر، نسجّله ونُقلع بأي حال —
  // فلا يبقى رفض غير ملتقَط يوقف العملية عند الإقلاع.
  ensureSchemaFile()
    .then(ensureColumns)
    .catch((e) => console.error('⚠️ الترقيات:', e?.message))
    .then(ensureAccounting)
    // قسم كلّ قطعة وفئة المنصّة التي تقع تحتها — يملأ العمود ويصحّح ما تغيّر (يمرّ
    // على أزواج متجر/فئة المتمايزة لا على المنتجات، ويكتب ما تغيّر فقط). بعد
    // ensureAccounting لا قبلها: فيها يُنشأ عمود platform_category، وكان الحساب
    // يسبقه بأوّل إقلاع فيفشل بصمت ويبقى العمود فارغاً.
    .then(() => recomputeDepartments())
    .catch((e) => console.error('⚠️ حساب أقسام المنتجات:', e?.message))
    .finally(start);
} else {
  start();
}

export default app;
