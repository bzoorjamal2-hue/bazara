-- ============================================================
--  مخطط قاعدة البيانات لمتجر الملابس الإلكتروني
--  idempotent: يصلح للتثبيت الجديد وللترقية (ADD COLUMN IF NOT EXISTS)
-- ============================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- جدول المستخدمين
CREATE TABLE IF NOT EXISTS users (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name          VARCHAR(100) NOT NULL,
    email         VARCHAR(255) NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone      VARCHAR(40) DEFAULT '';
-- حقول الاشتراك (Stripe)
ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_status    VARCHAR(20) NOT NULL DEFAULT 'inactive'; -- inactive|active|past_due|canceled
ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_plan      VARCHAR(20);   -- monthly|yearly
ALTER TABLE users ADD COLUMN IF NOT EXISTS current_period_end     TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_customer_id     TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_subscription_id TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS subscriber_code        VARCHAR(20) UNIQUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_started_at TIMESTAMPTZ;
-- استعادة كلمة المرور
ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_token         TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_token_expires TIMESTAMPTZ;
-- محاولاتُ إدخالِ كودِ الاسترجاعِ الحاليّ: خمسُ محاولاتٍ خاطئةٍ تُبطلُ الكود (ضدّ التخمين)
ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_attempts SMALLINT NOT NULL DEFAULT 0;

-- جدول المتاجر (متجر واحد لكل مستخدم)
CREATE TABLE IF NOT EXISTS stores (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    name        VARCHAR(120) NOT NULL,
    slug        VARCHAR(160) NOT NULL UNIQUE,
    description TEXT DEFAULT '',
    logo_url    TEXT DEFAULT '',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE stores ADD COLUMN IF NOT EXISTS phone         VARCHAR(40)  DEFAULT '';
ALTER TABLE stores ADD COLUMN IF NOT EXISTS whatsapp      VARCHAR(40)  DEFAULT '';
ALTER TABLE stores ADD COLUMN IF NOT EXISTS instagram     VARCHAR(120) DEFAULT '';
ALTER TABLE stores ADD COLUMN IF NOT EXISTS facebook      VARCHAR(200) DEFAULT '';
ALTER TABLE stores ADD COLUMN IF NOT EXISTS tiktok        VARCHAR(120) DEFAULT '';
ALTER TABLE stores ADD COLUMN IF NOT EXISTS theme_color   VARCHAR(20)  DEFAULT '#999795';
ALTER TABLE stores ADD COLUMN IF NOT EXISTS delivery_info TEXT DEFAULT '';
ALTER TABLE stores ADD COLUMN IF NOT EXISTS payment_info  TEXT DEFAULT '';
-- شرايح السلايدر (بانرات العرض) القابلة للتخصيص من صاحب المتجر
ALTER TABLE stores ADD COLUMN IF NOT EXISTS banners       JSONB DEFAULT '[]'::jsonb;
-- مناطق التوصيل المخصّصة [{name, fee}] + شحن مجاني فوق مبلغ (0 = معطّل)
ALTER TABLE stores ADD COLUMN IF NOT EXISTS delivery_zones     JSONB DEFAULT '[]'::jsonb;
ALTER TABLE stores ADD COLUMN IF NOT EXISTS free_shipping_over NUMERIC(10,2) DEFAULT 0;
-- أسعار شرائح التوصيل القابلة للتعديل {"wb":30,"quds":40,"dakhel":80} تُطبَّق على قائمة المدن الموحّدة
ALTER TABLE stores ADD COLUMN IF NOT EXISTS delivery_tiers     JSONB DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_stores_slug ON stores(slug);

-- فئات المنتجات المسموحة
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'product_category') THEN
        CREATE TYPE product_category AS ENUM ('men', 'women', 'kids', 'accessories');
    END IF;
END$$;

-- جدول المنتجات
CREATE TABLE IF NOT EXISTS products (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id    UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    name        VARCHAR(150) NOT NULL,
    price       NUMERIC(10,2) NOT NULL CHECK (price >= 0),
    description TEXT DEFAULT '',
    size        VARCHAR(50) DEFAULT '',
    color       VARCHAR(50) DEFAULT '',
    category    product_category NOT NULL DEFAULT 'men',
    image_url   TEXT DEFAULT '',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE products ADD COLUMN IF NOT EXISTS images    TEXT[]        DEFAULT '{}';
ALTER TABLE products ADD COLUMN IF NOT EXISTS old_price NUMERIC(10,2);
ALTER TABLE products ADD COLUMN IF NOT EXISTS stock     INTEGER; -- NULL = متوفّر دائماً، 0 = نفد
ALTER TABLE products ADD COLUMN IF NOT EXISTS featured  BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE products ADD COLUMN IF NOT EXISTS video_url TEXT DEFAULT ''; -- رابط فيديو المنتج (اختياري)
ALTER TABLE products ADD COLUMN IF NOT EXISTS size_stock JSONB DEFAULT '{}'::jsonb; -- مخزون لكل مقاس
ALTER TABLE products ADD COLUMN IF NOT EXISTS color_stock JSONB DEFAULT '{}'::jsonb; -- مخزون لكل لون ثم نمرة
ALTER TABLE products ADD COLUMN IF NOT EXISTS sale_ends_at TIMESTAMPTZ; -- نهاية العرض (عدّاد)
-- سعر التكلفة (شراء القطعة) — للمالك فقط، لا يظهر للزبون إطلاقاً. أساس حساب الربح.
ALTER TABLE products ADD COLUMN IF NOT EXISTS cost NUMERIC(10,2);

-- تحويل الفئة إلى نص حر (فئات أزياء مخصّصة) + إعادة تعيين القيم القديمة
-- مشروط: ALTER TYPE بلا شرط يُعيد بناء الجدول كلّه عند كل تنفيذ
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'products' AND column_name = 'category' AND data_type <> 'text'
  ) THEN
    ALTER TABLE products ALTER COLUMN category TYPE TEXT USING category::text;
  END IF;
END $$;
ALTER TABLE products ALTER COLUMN category SET DEFAULT 'dress';
UPDATE products SET category = CASE category
    WHEN 'women' THEN 'dress'
    WHEN 'men' THEN 'set'
    WHEN 'kids' THEN 'abaya'
    WHEN 'accessories' THEN 'hijab'
    ELSE category END
  WHERE category IN ('women', 'men', 'kids', 'accessories');

CREATE INDEX IF NOT EXISTS idx_products_store ON products(store_id);
CREATE INDEX IF NOT EXISTS idx_products_category ON products(category);
CREATE INDEX IF NOT EXISTS idx_products_featured ON products(featured);

-- جدول التقييمات والمراجعات (يكتبها أي زائر)
CREATE TABLE IF NOT EXISTS reviews (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    product_id  UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    author_name VARCHAR(100) NOT NULL,
    rating      SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
    comment     TEXT DEFAULT '',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_reviews_product ON reviews(product_id);

-- طلبات الاشتراك (تفعيل يدوي + دفع محلي)
CREATE TABLE IF NOT EXISTS subscription_requests (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    plan        VARCHAR(20) NOT NULL,                 -- monthly|yearly
    method      VARCHAR(40) DEFAULT '',               -- payoneer|bank|wallet...
    reference   TEXT DEFAULT '',                      -- رقم العملية/ملاحظة من المشترك
    status      VARCHAR(20) NOT NULL DEFAULT 'pending', -- pending|approved|rejected
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    reviewed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_subreq_user ON subscription_requests(user_id);
CREATE INDEX IF NOT EXISTS idx_subreq_status ON subscription_requests(status);

-- إعدادات المنصة (يحرّرها المدير من اللوحة) مثل تعليمات الدفع
CREATE TABLE IF NOT EXISTS app_settings (
    key   TEXT PRIMARY KEY,
    value TEXT DEFAULT ''
);

-- أكواد تفعيل الاشتراك (يولّدها المدير، يدخلها المشترك بعد التحويل)
CREATE TABLE IF NOT EXISTS activation_codes (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code       VARCHAR(30) UNIQUE NOT NULL,
    plan       VARCHAR(20) NOT NULL,            -- monthly|yearly
    used       BOOLEAN NOT NULL DEFAULT false,
    used_by    UUID REFERENCES users(id) ON DELETE SET NULL,
    used_at    TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_codes_used ON activation_codes(used);

-- الطلبات (الدفع بالبطاقة عبر Lahza)
CREATE TABLE IF NOT EXISTS orders (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id       UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    customer_name  VARCHAR(100) DEFAULT '',
    customer_email VARCHAR(255) DEFAULT '',
    customer_phone VARCHAR(40)  DEFAULT '',
    items          JSONB NOT NULL DEFAULT '[]',
    total          NUMERIC(10,2) NOT NULL,
    currency       VARCHAR(10) NOT NULL DEFAULT 'ILS',
    status         VARCHAR(20) NOT NULL DEFAULT 'pending', -- new|confirmed|shipped|delivered|cancelled (واتساب) أو pending|paid|failed (بطاقة)
    reference      TEXT,
    city           VARCHAR(80) DEFAULT '',
    address        TEXT DEFAULT '',
    notes          TEXT DEFAULT '',
    delivery_fee   NUMERIC(10,2) DEFAULT 0,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS coupon_code VARCHAR(40) DEFAULT '';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount NUMERIC(10,2) DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS stock_applied BOOLEAN NOT NULL DEFAULT false; -- خُصم المخزون؟
CREATE INDEX IF NOT EXISTS idx_orders_store ON orders(store_id);
CREATE INDEX IF NOT EXISTS idx_orders_reference ON orders(reference);

-- كوبونات الخصم (كود لكل متجر: نسبة % أو مبلغ ثابت)
CREATE TABLE IF NOT EXISTS coupons (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id    UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    code        VARCHAR(40) NOT NULL,
    type        VARCHAR(10) NOT NULL DEFAULT 'percent',   -- percent|fixed
    value       NUMERIC(10,2) NOT NULL DEFAULT 0,
    min_total   NUMERIC(10,2) NOT NULL DEFAULT 0,
    max_uses    INTEGER,                                  -- NULL = غير محدود
    used_count  INTEGER NOT NULL DEFAULT 0,
    expires_at  TIMESTAMPTZ,                              -- NULL = بلا انتهاء
    active      BOOLEAN NOT NULL DEFAULT true,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (store_id, code)
);
CREATE INDEX IF NOT EXISTS idx_coupons_store ON coupons(store_id);
-- إعداداتُ تحديدِ الكوبون: على أيِّ قطع، ومتى يبدأ، وسقفُ الخصم، ولمن (حدٌّ لكلِّ زبونة / أوّلُ طلب)
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS scope            VARCHAR(12) NOT NULL DEFAULT 'all'; -- all|categories|products
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS scope_ids        JSONB NOT NULL DEFAULT '[]';        -- مفاتيحُ الفئات أو معرّفاتُ القطع
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS max_discount     NUMERIC(10,2);                      -- سقفُ خصمِ النسبة (NULL = بلا سقف)
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS starts_at        TIMESTAMPTZ;                        -- NULL = فوراً
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS per_customer     INTEGER;                            -- NULL = بلا حدّ لكلّ زبونة
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS first_order_only BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS min_items        INTEGER NOT NULL DEFAULT 0;
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS exclude_sale     BOOLEAN NOT NULL DEFAULT false;

-- طلبات لم تكتمل: الزبونة عبّأت بياناتها بشاشة الإتمام ولم تؤكّد — يتابعها صاحب المتجر
-- (صف واحد لكل زبون/متجر يُحدَّث مع كل تعديل، ويُحذف تلقائياً عند إتمام الطلب فعلياً)
CREATE TABLE IF NOT EXISTS abandoned_checkouts (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id   UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    name       VARCHAR(100) DEFAULT '',
    phone      VARCHAR(40) NOT NULL,          -- أرقام فقط (مطبَّع للمطابقة مع الطلبات)
    city       VARCHAR(80) DEFAULT '',
    address    TEXT DEFAULT '',
    items      JSONB NOT NULL DEFAULT '[]',
    total      NUMERIC(10,2) DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (store_id, phone)
);
CREATE INDEX IF NOT EXISTS idx_abandoned_store ON abandoned_checkouts(store_id);

-- طلبات التنبيه عند توفّر المنتج (نمرة/لون نفد)
CREATE TABLE IF NOT EXISTS stock_requests (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id     UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    product_id   UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    product_name VARCHAR(150) DEFAULT '',
    color        VARCHAR(50) DEFAULT '',
    size         VARCHAR(20) DEFAULT '',
    phone        VARCHAR(40) NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE stock_requests ADD COLUMN IF NOT EXISTS order_id UUID REFERENCES orders(id) ON DELETE SET NULL; -- حُوّل لطلب حقيقي
-- بيانات الزبونة الكاملة (تُجمع عند الطلب كأنه طلب عادي) → يعرفها المتجر ويحوّلها بضغطة
ALTER TABLE stock_requests ADD COLUMN IF NOT EXISTS customer_name VARCHAR(100) DEFAULT '';
ALTER TABLE stock_requests ADD COLUMN IF NOT EXISTS city VARCHAR(80) DEFAULT '';
ALTER TABLE stock_requests ADD COLUMN IF NOT EXISTS address TEXT DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_stockreq_store ON stock_requests(store_id);

-- مصاريف المتجر (إعلانات، تغليف، إيجار، رواتب…) — أساس صافي الربح.
-- spent_at تاريخ الصرف الفعلي لا وقت الإدخال: المالكة قد تُدخل مصروف أمس اليوم.
CREATE TABLE IF NOT EXISTS expenses (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id   UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    category   VARCHAR(30) NOT NULL DEFAULT 'other',
    amount     NUMERIC(12,2) NOT NULL CHECK (amount >= 0),
    note       VARCHAR(200) DEFAULT '',
    spent_at   DATE NOT NULL DEFAULT CURRENT_DATE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_expenses_store_date ON expenses(store_id, spent_at DESC);

-- تسوية التحصيل: لحظة استلام ثمن الطلب من شركة التوصيل. NULL = المبلغ ما زال
-- عند الشركة. يفصل «بِعتُ» عن «قبضتُ» فلا يبدو المتجر رابحاً ونصف ماله عالق.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS collected_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_orders_collected ON orders(store_id, collected_at);

-- ── إشراف المدير ───────────────────────────────────────────────────────────
-- إخفاء منتج مخالف بسببٍ مسجَّل. كان البديل الوحيد إيقاف اشتراك المتجر كلّه:
-- عقوبةٌ واحدة قاسية بدل أداةٍ دقيقة.
ALTER TABLE products ADD COLUMN IF NOT EXISTS hidden_at TIMESTAMPTZ;
ALTER TABLE products ADD COLUMN IF NOT EXISTS hidden_reason VARCHAR(200) DEFAULT '';
ALTER TABLE products ADD COLUMN IF NOT EXISTS hidden_by UUID REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_products_hidden ON products(hidden_at);

-- سجلّ أفعال المدير: من فعل ماذا ومتى. كانت التفعيلات والحذف وتصفير كلمات
-- السرّ تُنفَّذ بلا أثر، فلا سبيل لمعرفة ما جرى إن وقع خطأ.
CREATE TABLE IF NOT EXISTS admin_actions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id UUID REFERENCES users(id) ON DELETE SET NULL,
  admin_email VARCHAR(160) NOT NULL DEFAULT '',
  action VARCHAR(40) NOT NULL,
  target_type VARCHAR(20) NOT NULL DEFAULT '',
  target_id VARCHAR(80) NOT NULL DEFAULT '',
  target_label VARCHAR(200) NOT NULL DEFAULT '',
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_admin_actions_time ON admin_actions(created_at DESC);

-- إيقاف إداريّ مؤقّت بسبب — بين «كل شيء بخير» و«حذف الحساب».
ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_reason VARCHAR(200) DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_by UUID REFERENCES users(id) ON DELETE SET NULL;

-- فئات المنصّة التي يعرّفها المدير (إضافات + إخفاء مدمجة) — كانت مكتوبةً في الكود.
ALTER TABLE site_settings ADD COLUMN IF NOT EXISTS platform_categories JSONB NOT NULL DEFAULT '{}'::jsonb;

-- ── البائعة الآلية ────────────────────────────────────────────────────────
-- تردُّ على الزبونة باسم المتجر حين لا تكون التاجرة على الشاشة. ما تقوله محسوبٌ
-- عندنا لا عند النموذج: التوفّر من color_stock الحيّ، والسعر من سُلَّمٍ لا ينزل
-- تحت floor_price. (المرجع هنا، والترقية الفعلية في ensureAccounting بـ index.js)
ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_enabled BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_channels JSONB NOT NULL DEFAULT '["site"]'::jsonb;
ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_mode VARCHAR(12) NOT NULL DEFAULT 'always'; -- always | first | offhours
ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_tone VARCHAR(12) NOT NULL DEFAULT 'warm';
ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_dialect VARCHAR(12) NOT NULL DEFAULT 'ps';
ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_hours JSONB NOT NULL DEFAULT '{"from":"09:00","to":"21:00"}'::jsonb;
ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_haggle BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_haggle_steps SMALLINT NOT NULL DEFAULT 2;
ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_signature VARCHAR(120) NOT NULL DEFAULT '';
ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_notes TEXT NOT NULL DEFAULT '';
ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_promo_product UUID;
ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_quota_used INTEGER NOT NULL DEFAULT 0;
ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_quota_month VARCHAR(7) NOT NULL DEFAULT '';
ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_replies_total INTEGER NOT NULL DEFAULT 0;
ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_handoffs_total INTEGER NOT NULL DEFAULT 0;
-- أدنى سعر تقبله التاجرة لهذه القطعة. NULL = لا مفاصلة عليها.
ALTER TABLE products ADD COLUMN IF NOT EXISTS floor_price NUMERIC(10,2);
ALTER TABLE ig_conversations ADD COLUMN IF NOT EXISTS bot_paused BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE ig_conversations ADD COLUMN IF NOT EXISTS bot_replies SMALLINT NOT NULL DEFAULT 0;
ALTER TABLE ig_conversations ADD COLUMN IF NOT EXISTS bot_stage SMALLINT NOT NULL DEFAULT 0;
ALTER TABLE ig_messages ADD COLUMN IF NOT EXISTS ai BOOLEAN NOT NULL DEFAULT false;

-- ── مصنع الإعلانات ────────────────────────────────────────────────────────
-- حملة محفوظة بالطابور: نصوصها وجمهورها وميزانيتها و**وصفة** صورتها لا الصورة
-- نفسها — الصورة تُرسم بمتصفّح التاجرة، فلا كريدت يُصرف من حساب الوسائط المحدود.
CREATE TABLE IF NOT EXISTS ad_campaigns (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id    UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    product_id  UUID REFERENCES products(id) ON DELETE SET NULL,
    name        VARCHAR(160) NOT NULL DEFAULT '',
    goal        VARCHAR(16) NOT NULL DEFAULT 'sales',   -- sales | traffic | messages | awareness
    status      VARCHAR(12) NOT NULL DEFAULT 'draft',   -- draft | ready | published
    copies      JSONB NOT NULL DEFAULT '[]'::jsonb,     -- ثلاث نسخ إعلانية
    chosen      SMALLINT NOT NULL DEFAULT 0,
    audience    JSONB NOT NULL DEFAULT '{}'::jsonb,
    budget      NUMERIC(10,2) NOT NULL DEFAULT 0,       -- يوميّة
    days        SMALLINT NOT NULL DEFAULT 5,
    creative    JSONB NOT NULL DEFAULT '{}'::jsonb,     -- وصفة الصورة (قالب/مقاس/ألوان)
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    published_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_adcamp_store ON ad_campaigns(store_id, created_at DESC);

-- معرّفات ما أُنشئ عند ميتا لكل حملة، والحساب الإعلاني المربوط لكل متجر
ALTER TABLE ad_campaigns ADD COLUMN IF NOT EXISTS meta_account_id  VARCHAR(40) DEFAULT '';
ALTER TABLE ad_campaigns ADD COLUMN IF NOT EXISTS meta_campaign_id VARCHAR(40) DEFAULT '';
ALTER TABLE ad_campaigns ADD COLUMN IF NOT EXISTS meta_adset_id    VARCHAR(40) DEFAULT '';
ALTER TABLE ad_campaigns ADD COLUMN IF NOT EXISTS meta_ad_id       VARCHAR(40) DEFAULT '';
ALTER TABLE ad_campaigns ADD COLUMN IF NOT EXISTS meta_status      VARCHAR(12) NOT NULL DEFAULT '';
ALTER TABLE ad_campaigns ADD COLUMN IF NOT EXISTS settings         JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE ad_campaigns ADD COLUMN IF NOT EXISTS meta_ad_ids      JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE stores ADD COLUMN IF NOT EXISTS ads_account_id VARCHAR(40) NOT NULL DEFAULT '';
ALTER TABLE stores ADD COLUMN IF NOT EXISTS ads_currency   VARCHAR(8)  NOT NULL DEFAULT '';

-- وضع التجربة: البائعة تردّ على حسابات إنستغرام المذكورة وحدها
ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_test_only BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_test_accounts JSONB NOT NULL DEFAULT '[]'::jsonb;
-- متى سُلّمت المحادثة للتاجرة — التسليم يسقط بعد ساعات أو حين تردّ هي
ALTER TABLE ig_conversations ADD COLUMN IF NOT EXISTS bot_paused_at TIMESTAMPTZ;
-- هامش المفاصلة بالشيكل: يُحسب وقت الردّ فتأخذه القطع الجديدة تلقائياً
ALTER TABLE stores ADD COLUMN IF NOT EXISTS bot_haggle_margin NUMERIC(10,2) NOT NULL DEFAULT 10;
-- قناة المحادثة: دايركت إنستغرام أم ماسنجر الصفحة
ALTER TABLE ig_conversations ADD COLUMN IF NOT EXISTS channel VARCHAR(16) NOT NULL DEFAULT 'instagram';
-- متى أرسلت البائعة آخر رسالة — حارس «التاجرة على الشاشة» يقيس عليه
ALTER TABLE ig_conversations ADD COLUMN IF NOT EXISTS bot_sent_at TIMESTAMPTZ;
-- متى وصل المتجر آخر تقرير أسبوعي — حارس «مرّة بالأسبوع»
ALTER TABLE stores ADD COLUMN IF NOT EXISTS weekly_report_at TIMESTAMPTZ;
