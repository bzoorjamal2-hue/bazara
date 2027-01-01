import { query } from '../config/db.js';
import { mapProduct } from './product.controller.js';
import { activeStoreSql } from '../utils/subscription.js';
import { notifyStoreOwner } from '../utils/notify.js';
import { statusLabelAr as opostStatusLabelAr } from '../config/opost.js';
import { epsStatusLabelAr } from '../config/eps.js';
import { normalizeTiers, villagesByCity, flatInternalLocalities, mapExternalLocalities, sameName, tierOfCity } from '../config/deliveryCities.js';
import { fetchCities, fetchAreas, cachedLocalities, fetchAllLocalities } from '../config/opost.js';
import { ensureToken } from './opost.controller.js';
import { categoryAliases } from '../utils/category.js';
import { BUILTIN_CATS, normDept, normDepts, withPlatformLinks } from '../utils/department.js';
import { paidOnline, codAmount } from '../utils/cod.js';
import { PHONE9 } from '../utils/phone9.js';
import { clearPublicCache } from '../middleware/cache.js';

// أعمدة المنتج + بيانات المتجر + تجميع التقييمات. نربط users لفلترة المشتركين الفعّالين.
const PRODUCT_SELECT = `
  SELECT p.id, p.store_id, p.name, p.price, p.old_price, p.sale_ends_at, p.description, p.size, p.color,
         p.category, p.department, p.platform_category, p.image_url, p.images, p.video_url, p.stock,
         p.sold_count, p.size_stock, p.color_stock, p.color_images, p.featured, p.created_at,
         s.slug AS store_slug, s.name AS store_name, s.logo_url AS store_logo,
         s.whatsapp AS store_whatsapp, s.instagram AS store_instagram, s.phone AS store_phone,
         s.size_chart AS store_size_chart, s.return_policy AS store_return_policy,
         s.fb_pixel AS store_fb_pixel, s.tiktok_pixel AS store_tiktok_pixel, s.ga_id AS store_ga_id,
         s.custom_categories AS store_custom_categories, s.category_meta AS store_category_meta,
         COALESCE(r.avg, 0) AS rating_avg, COALESCE(r.cnt, 0) AS rating_count
  FROM products p
  -- p.hidden_at: المنتج المخفيّ إدارياً لا يظهر لأي زائر. الشرط في الوصل لا في
  -- WHERE كي يسري على كل مستدعٍ بلا أن يضيفه بنفسه.
  JOIN stores s ON s.id = p.store_id AND p.hidden_at IS NULL
  JOIN users u ON u.id = s.user_id
  -- التقييماتُ لكلِّ قطعةٍ بعينِها (LATERAL بفهرسِ product_id). كان تجميعاً لجدولِ التقييماتِ
  -- كاملاً ثمّ وصلاً — يُعادُ مع كلِّ قائمةٍ مهما صغُرت، ويكبرُ مع كلِّ تقييمٍ بالمنصّة.
  LEFT JOIN LATERAL (
    SELECT AVG(rating)::numeric AS avg, COUNT(*)::int AS cnt
    FROM reviews WHERE product_id = p.id
  ) r ON true
`;

function mapStorePublic(s) {
  return {
    id: s.id,
    name: s.name,
    slug: s.slug,
    description: s.description,
    logoUrl: s.logo_url,
    phone: s.phone,
    whatsapp: s.whatsapp,
    instagram: s.instagram,
    facebook: s.facebook,
    tiktok: s.tiktok,
    themeColor: s.theme_color,
    deliveryInfo: s.delivery_info,
    paymentInfo: s.payment_info,
    banners: Array.isArray(s.banners) ? s.banners : [],
    freeShippingOver: Number(s.free_shipping_over || 0),
    referralPercent: Number(s.referral_percent || 0),
    sizeChart: s.size_chart && typeof s.size_chart === 'object' ? s.size_chart : {},
    returnPolicy: s.return_policy || '',
    announcement: s.announcement || '',
    announcementEn: s.announcement_en || '',
    tagline: s.tagline || '',
    taglineEn: s.tagline_en || '',
    welcomeOffer: s.welcome_offer || '',
    categoryMeta: s.category_meta && typeof s.category_meta === 'object' ? s.category_meta : {},
    customCategories: withPlatformLinks(s.custom_categories),
    departments: normDepts(s.departments),
    collections: Array.isArray(s.collections) ? s.collections : [],
    sectionLayout: ['mixed', 'grid', 'rail'].includes(s.section_layout) ? s.section_layout : 'mixed',
    ownerPhone: s.owner_phone || '', // رقم المالك من التسجيل (احتياطي للواتساب)
    // بكسلات تمويل المتجر — تُحقن بصفحات المتجر لتتبّع إعلانات المالك
    fbPixel: s.fb_pixel || '',
    tiktokPixel: s.tiktok_pixel || '',
    gaId: s.ga_id || '',
    // نقاط الولاء — نعرضها للزبون كتشجيع (كل N طلبات → خصم %)
    loyaltyEvery: Number(s.loyalty_every || 0),
    loyaltyPercent: Number(s.loyalty_percent || 0),
    // عرض الفلاش — بانر عدّاد تنازلي + خصم عند الطلب (نعرضه فقط ما دام فعّالاً)
    flashPercent: Number(s.flash_percent || 0),
    flashEndsAt: s.flash_ends_at,
    featured: Boolean(s.featured), // متجر مميّز يختاره المدير — شارة ذهبية بالرئيسية
    createdAt: s.created_at,
  };
}

function mapStory(s) {
  return {
    id: s.id,
    mediaUrl: s.media_url,
    mediaType: s.media_type,
    productId: s.product_id || null,
    caption: s.caption || '',
    views: s.views != null ? Number(s.views) : 0,
    createdAt: s.created_at,
  };
}

// الفئات المخصّصة عبر كل المتاجر الفعّالة، مجمّعة وموحّدة بالمفتاح (أول ظهور يفوز).
// تُعامَل كفئات بازارا الأصلية: تظهر بالرئيسية العامة وصفحة التصنيفات، والضغط عليها
// يفتح منتجاتها من كل المتاجر. هكذا أي فئة يضيفها أي متجر تنتشر تلقائياً بالموقع العام.
async function aggregateCustomCategories() {
  const active = activeStoreSql('u');
  const r = await query(
    `SELECT s.custom_categories FROM stores s JOIN users u ON u.id = s.user_id
     WHERE ${active} AND s.custom_categories IS NOT NULL`
  );
  const map = new Map();
  for (const row of r.rows) {
    const arr = Array.isArray(row.custom_categories) ? row.custom_categories : [];
    for (const c of arr) {
      if (c && c.key && !map.has(c.key)) map.set(c.key, { key: c.key, name: c.name || c.key, image: c.image || '', dept: normDept(c.dept) });
    }
  }
  return [...map.values()];
}

// نقطة خفيفة لصفحة التصنيفات العامة: تعيد الفئات المخصّصة المجمّعة (الأصلية ثابتة بالواجهة)
export async function getPublicCategories(_req, res, next) {
  try {
    const customCategories = await aggregateCustomCategories();
    res.set('Cache-Control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=300');
    res.json({ customCategories });
  } catch (err) {
    next(err);
  }
}

export async function getHomeData(_req, res, next) {
  try {
    const active = activeStoreSql('u');
    const stores = await query(
      // الثمانيةُ أوّلاً ثمّ عدُّ قطعِها — لا وصلَ كلِّ المتاجرِ بكلِّ القطعِ ثمّ التجميع
      `SELECT s.*, (SELECT COUNT(*)::int FROM products p WHERE p.store_id = s.id) AS products_count
       FROM stores s
       JOIN users u ON u.id = s.user_id
       WHERE ${active}
       ORDER BY s.featured DESC, s.created_at DESC LIMIT 8`
    );

    const featured = await query(`${PRODUCT_SELECT} WHERE p.featured = true AND ${active} ORDER BY p.created_at DESC LIMIT 8`);
    const latest = await query(`${PRODUCT_SELECT} WHERE ${active} ORDER BY p.created_at DESC LIMIT 12`);
    // صفقات اليوم: أعلى نسب الخصم عبر المنصّة (للريل الأفقي في الرئيسية)
    const deals = await query(
      `${PRODUCT_SELECT} WHERE p.old_price IS NOT NULL AND p.old_price > p.price AND ${active}
       ORDER BY (1 - p.price / NULLIF(p.old_price, 0)) DESC, p.created_at DESC LIMIT 10`
    );
    // الأكثر مبيعاً: إثبات اجتماعي حقيقي من عدّاد المبيعات المؤكّدة
    const bestSellers = await query(
      `${PRODUCT_SELECT} WHERE p.sold_count > 0 AND ${active}
       ORDER BY p.sold_count DESC, p.created_at DESC LIMIT 10`
    );
    // بانرات الصفحة الرئيسية (يتحكّم بها المدير) — قد لا يوجد الجدول بعد على نسخ قديمة
    let homeBanners = [];
    let announcement = '';
    let announcementEn = '';
    let lookbook = null;
    // المجموعاتُ التحريريّةُ لم تكن تُقرأُ أصلاً: المديرُ يحرّرُها بلوحةِ «سلايدر
    // الموقع» وتُحفَظُ بالجدول، ثمّ لا يطلبُها هذا الاستعلامُ فلا تصلُ الصفحةَ
    // الرئيسيّةَ أبداً — قسمٌ كاملٌ يُحرَّرُ ولا يظهر.
    let collections = [];
    try {
      const sb = await query('SELECT home_banners, announcement, announcement_en, lookbook, collections FROM site_settings WHERE id = 1');
      homeBanners = Array.isArray(sb.rows[0]?.home_banners) ? sb.rows[0].home_banners : [];
      announcement = sb.rows[0]?.announcement || '';
      announcementEn = sb.rows[0]?.announcement_en || '';
      collections = Array.isArray(sb.rows[0]?.collections) ? sb.rows[0].collections : [];
      const lb = sb.rows[0]?.lookbook;
      const lbImg = lb && typeof lb === 'object' && typeof lb.image === 'string' ? lb.image.trim() : '';
      lookbook = lbImg ? lb : null;
    } catch { /* الجدول/الأعمدة غير موجودة بعد */ }

    // الفئات المخصّصة المجمّعة عبر المتاجر — تظهر بشبكة فئات الرئيسية كفئات بازارا الأصلية
    const customCategories = await aggregateCustomCategories();

    res.set('Cache-Control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=300'); // كاش حافة Vercel
    res.json({
      stores: stores.rows.map((s) => ({ ...mapStorePublic(s), productsCount: s.products_count })),
      featured: featured.rows.map(mapProduct),
      products: latest.rows.map(mapProduct),
      deals: deals.rows.map(mapProduct),
      bestSellers: bestSellers.rows.map(mapProduct),
      customCategories,
      homeBanners,
      announcement,
      announcementEn,
      lookbook,
      collections,
    });
  } catch (err) {
    next(err);
  }
}

export async function getStoreBySlug(req, res, next) {
  const { slug } = req.params;
  try {
    const active = activeStoreSql('u');
    const storeResult = await query(
      `SELECT s.*, u.phone AS owner_phone FROM stores s JOIN users u ON u.id = s.user_id
       WHERE (s.slug = $1 OR $1 = ANY(s.old_slugs)) AND ${active}`,
      [slug]
    );
    const store = storeResult.rows[0];
    if (!store) return res.status(404).json({ error: 'المتجر غير موجود.' });

    // نجلب كل المنتجات (الواجهة تفلتر/تفرز فوراً بالمتصفّح)، مع سقف أمان يمنع تحميلاً ضخماً لو كبر المتجر جداً
    const productsResult = await query(
      `${PRODUCT_SELECT} WHERE p.store_id = $1 ORDER BY p.featured DESC, p.created_at DESC LIMIT 500`,
      [store.id]
    );

    // ستوريات المتجر الفعّالة (لم تنتهِ بعد) — للعرض على دائرة الستوري
    const storiesResult = await query(
      `SELECT id, media_url, media_type, product_id, caption, views, created_at FROM stories WHERE store_id = $1 AND expires_at > now() ORDER BY created_at ASC`,
      [store.id]
    );

    res.json({
      store: mapStorePublic(store),
      products: productsResult.rows.map(mapProduct),
      stories: storiesResult.rows.map(mapStory),
    });
  } catch (err) {
    next(err);
  }
}

// تتبّع الطلبات: الزبون يُدخل رقم هاتفه فيرى حالة طلباته (مطابقة بآخر 9 أرقام لتفادي اختلاف الصيغة)
export async function trackOrders(req, res, next) {
  const phone = String(req.body.phone || '').replace(/\D/g, '');
  // آخرُ ٩ أرقام تطابقُ الرقمَ بأيِّ صيغة (059… / +970 59… / 97259…) — وبفهرسٍ عليها
  // (idx_orders_phone9) لا مسحاً لكلِّ طلباتِ المنصّة مع كلِّ بحث
  if (phone.length < 9) return res.status(400).json({ error: 'أدخلي رقم الجوّال كاملاً.' });
  const last9 = phone.slice(-9);
  // الرقمُ وحدَه ليس إثباتاً: أرقامُ الجوّالات معروفةٌ وتُخمَّن، وكان أيُّ أحدٍ يكتبُ رقمَ
  // زبونةٍ فيرى اسمَها وعنوانَها وكلَّ طلباتِها. فصارَ التتبّعُ يحتاجُ رقمَ طلبٍ واحدٍ على
  // الأقلّ لهذا الجوّال — يكتبُه الزبونُ أو يحفظُه جهازُه من طلباتِه السابقة (refs).
  const norm = (v) => String(v || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 20);
  const refs = [...new Set([req.body.reference, ...(Array.isArray(req.body.refs) ? req.body.refs.slice(0, 30) : [])]
    .map(norm).filter((r) => r.length >= 6))];
  if (!refs.length) return res.status(403).json({ code: 'need_ref', error: 'اكتبي رقم الطلب مع رقم الجوّال.' });
  try {
    const own = await query(
      `SELECT 1 FROM orders WHERE reference = ANY($1) AND ${PHONE9('customer_phone')} = $2 LIMIT 1`,
      [refs, last9]
    );
    if (!own.rows[0]) return res.status(403).json({ code: 'need_ref', error: 'رقم الطلب ما بيطابق رقم الجوّال.' });
    const r = await query(
      `SELECT o.reference, o.status, o.items, o.total, o.delivery_fee, o.discount, o.coupon_code,
              o.created_at, o.status_at, o.payment_method, o.city, o.area, o.address, o.notes,
              o.customer_name, o.customer_phone,
              s.name AS store_name, s.slug AS store_slug, s.logo_url AS store_logo, s.whatsapp AS store_whatsapp,
              o.opost_tracking, o.opost_status, o.opost_sent_at,
              o.eps_barcode, o.eps_status, o.eps_sent_at,
              o.gobox_barcode, o.gobox_status, o.gobox_sent_at
       FROM orders o JOIN stores s ON s.id = o.store_id
       WHERE ${PHONE9('o.customer_phone')} = $1
       ORDER BY o.created_at DESC LIMIT 20`,
      [last9]
    );
    // معلومات شركة التوصيل للزبون: الاسم + الحالة الحيّة (معرّبة) + رقم التتبّع.
    // '✓' يعني أُرسل بلا رقم تتبّع من الشركة — لا نعرضه كرقم.
    const courierInfo = (o) => {
      const clean = (v) => (v && v !== '✓' ? String(v) : '');
      if (o.opost_tracking) return { courier: 'أوبتيموس', tracking: clean(o.opost_tracking), courierStatus: o.opost_status ? opostStatusLabelAr(o.opost_status) : '', sentAt: o.opost_sent_at };
      if (o.eps_barcode) return { courier: 'EPS', tracking: clean(o.eps_barcode), courierStatus: o.eps_status ? epsStatusLabelAr(o.eps_status) : '', sentAt: o.eps_sent_at };
      if (o.gobox_barcode) return { courier: 'gobox', tracking: clean(o.gobox_barcode), courierStatus: o.gobox_status ? epsStatusLabelAr(o.gobox_status) : '', sentAt: o.gobox_sent_at };
      return { courier: '', tracking: '', courierStatus: '', sentAt: null };
    };
    res.json({
      // التتبّعُ صار يحملُ الطلبَ كاملاً لا حالتَه فقط: تواريخُ المراحل، وتفصيلُ
      // الحساب، وقسمةُ المدفوعِ والمستحقّ، والعنوانُ — فتُبنى منه صفحةٌ تُجيبُ
      // عن «متى» و«كم» و«إلى أين»، وتُخرِجُ شهادةَ شراءٍ بلا نداءٍ ثانٍ.
      orders: r.rows.map((o) => ({
        reference: o.reference,
        status: o.status,
        // بلا سعر التكلفة: الطلب يحفظ cost لحساب أرباح التاجرة — ما بيطلع للزبونة أبداً
        items: (Array.isArray(o.items) ? o.items : []).map(({ cost, ...it }) => it), // eslint-disable-line no-unused-vars
        total: Number(o.total),
        deliveryFee: Number(o.delivery_fee || 0),
        discount: Number(o.discount || 0),
        couponCode: o.coupon_code || '',
        paymentMethod: o.payment_method || 'cod',
        paidOnline: paidOnline(o),
        codDue: codAmount(o),
        city: o.city || '',
        area: o.area || '',
        // شريحةُ المكان — منها تُشتَقُّ المدّةُ المتوقّعةُ بصفحةِ التتبّع
        etaTier: tierOfCity(o.area || o.city),
        address: o.address || '',
        notes: o.notes || '',
        customerName: o.customer_name || '',
        customerPhone: o.customer_phone || '',
        storeName: o.store_name,
        storeSlug: o.store_slug,
        storeLogo: o.store_logo || '',
        storeWhatsapp: o.store_whatsapp || '',
        createdAt: o.created_at,
        // متى بلغَ كلَّ مرحلة — فارغٌ للطلباتِ التي سبقت هذا العمود
        statusAt: o.status_at && typeof o.status_at === 'object' ? o.status_at : {},
        ...courierInfo(o),
      })),
    });
  } catch (err) {
    next(err);
  }
}

// ───────── معاينة خصم الولاء: هل يستحق هذا الرقم خصماً على طلبه القادم؟ ─────────
// (كل N طلبات مؤكّدة → خصم % يحدّدهما المتجر. الخادم يعيد الحساب عند إنشاء الطلب)
export async function loyaltyPreview(req, res, next) {
  const slug = String(req.body.slug || '').trim();
  const phone = String(req.body.phone || '').replace(/\D/g, '');
  try {
    if (!slug || phone.length < 9) return res.json({ percent: 0 });
    const sr = await query('SELECT id, loyalty_every, loyalty_percent FROM stores WHERE slug = $1', [slug]);
    const s = sr.rows[0];
    const every = Number(s?.loyalty_every || 0);
    const percent = Number(s?.loyalty_percent || 0);
    if (!s || every < 2 || percent <= 0) return res.json({ percent: 0 });
    // نفس منطق الإنشاء (الحكم): مؤكّدة تُحدّد الاستحقاق، ووجود طلب ولاء معلّق
    // (جديد وأخذ الخصم) يمنع الوعد به ثانية — كي لا يخالف البانرُ الخصمَ الفعلي.
    const cr = await query(
      `SELECT
         COUNT(*) FILTER (WHERE status IN ('confirmed','shipped','delivered'))::int AS confirmed,
         COUNT(*) FILTER (WHERE status = 'new' AND discount > 0 AND coupon_code = '' AND COALESCE(referral_code,'') = '')::int AS pending_reward
       FROM orders
       WHERE store_id = $1 AND ${PHONE9('customer_phone')} = $2`,
      [s.id, phone.slice(-9)]
    );
    const confirmed = cr.rows[0].confirmed;
    const eligible = confirmed > 0 && confirmed % every === 0 && cr.rows[0].pending_reward === 0;
    res.json({ percent: eligible ? percent : 0, orders: confirmed });
  } catch (err) {
    next(err);
  }
}

// قائمة الأماكن المسطّحة للمتجر: كل مدينة وكل قرية بندٌ مستقل قابل للاختيار.
// للمتاجر المربوطة: قائمة أوبتيموس الكاملة (مدن + مناطق) — المصدر الحقيقي. البناء
// ثقيل فلا نؤخّر الزبون: إن كانت مخزّنة نستعملها فوراً، وإلا نطلق بناءها بالخلفية
// ونرجّع قائمتنا الداخلية (شاملة كفاية) الآن؛ الزبون التالي يشوف قائمة أوبتيموس.
async function localitiesForStore(s, tiers) {
  if (s.opost_connected) {
    const cached = cachedLocalities();
    if (cached && cached.length) return mapExternalLocalities(cached, tiers);
    // كاش فاضٍ: ابنِ بالخلفية (بلا await) وارجع القائمة الداخلية الآن
    ensureToken(s).then((token) => fetchAllLocalities(token)).catch(() => {});
  }
  return flatInternalLocalities(tiers);
}

// ───────── GET /api/public/store/:slug/areas?city=<اسم المدينة> ─────────
// مناطق/قرى مدينة معيّنة: من أوبتيموس للمتاجر المربوطة (كل مناطق الشركة بلا نقصان)،
// وإلا قرى المدينة من قائمتنا. تُستدعى بعد اختيار الزبون لمدينته.
export async function getStoreAreas(req, res, next) {
  const { slug } = req.params;
  const cityName = String(req.query.city || '').trim();
  try {
    if (!cityName) return res.json({ areas: [] });
    const r = await query(
      `SELECT id, opost_connected, opost_access_token, opost_refresh_token, opost_token_expires
       FROM stores WHERE slug = $1`,
      [slug]
    );
    const s = r.rows[0];
    if (!s) return res.status(404).json({ error: 'المتجر غير موجود.' });
    const fallback = () => res.json({ areas: (villagesByCity()[cityName] || []).map((n) => ({ name: n })) });
    if (!s.opost_connected) return fallback();
    try {
      const token = await ensureToken(s);
      const city = (await fetchCities(token)).find((x) => sameName(x.name, cityName));
      if (!city) return fallback();
      const areas = (await fetchAreas(token, city.id)).map((a) => ({ name: String(a.name || '').trim() })).filter((a) => a.name);
      return areas.length ? res.json({ areas }) : fallback();
    } catch {
      return fallback();
    }
  } catch (err) {
    next(err);
  }
}

// ───────── متابعة إشعارات متجر (Web Push، بلا تسجيل دخول) ─────────
// POST /api/public/store/:slug/follow — تسجّل اشتراك الجهاز لمتجر معيّن
export async function followStore(req, res, next) {
  const { slug } = req.params;
  const sub = req.body.subscription;
  if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) {
    return res.status(400).json({ error: 'اشتراك غير صالح.' });
  }
  try {
    const r = await query('SELECT id FROM stores WHERE slug = $1', [slug]);
    if (!r.rows[0]) return res.status(404).json({ error: 'المتجر غير موجود.' });
    await query(
      `INSERT INTO store_followers (store_id, endpoint, p256dh, auth)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (store_id, endpoint) DO UPDATE SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth`,
      [r.rows[0].id, sub.endpoint, sub.keys.p256dh, sub.keys.auth]
    );
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
}

// POST /api/public/store/:slug/unfollow — يلغي متابعة الجهاز
export async function unfollowStore(req, res, next) {
  const { slug } = req.params;
  const endpoint = req.body.endpoint || '';
  try {
    const r = await query('SELECT id FROM stores WHERE slug = $1', [slug]);
    if (!r.rows[0]) return res.status(404).json({ error: 'المتجر غير موجود.' });
    await query('DELETE FROM store_followers WHERE store_id = $1 AND endpoint = $2', [r.rows[0].id, endpoint]);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
}

// بيانات خفيفة للسلة: مناطق التوصيل + شحن مجاني + واتساب (بلا تحميل المنتجات)
export async function getStoreCheckout(req, res, next) {
  const { slug } = req.params;
  try {
    const r = await query(
      `SELECT id, name, phone, whatsapp, delivery_tiers, free_shipping_over, flash_percent, flash_ends_at,
              opost_connected, opost_access_token, opost_refresh_token, opost_token_expires,
              card_payment_enabled, paytabs_entity_id, lahza_subaccount
       FROM stores WHERE slug = $1`,
      [slug]
    );
    const s = r.rows[0];
    if (!s) return res.status(404).json({ error: 'المتجر غير موجود.' });
    // عرض الفلاش الفعّال فقط (لم ينتهِ بعد) — كي تعرضه السلة وتطبّق خصمه للعرض
    const flashActive = Number(s.flash_percent || 0) > 0 && s.flash_ends_at && new Date(s.flash_ends_at).getTime() > Date.now();
    const tiers = normalizeTiers(s.delivery_tiers);
    res.json({
      // هويّةُ المتجر: تُكتَبُ على شهادةِ الشراءِ التي تحفظُها الزبونةُ بعد الطلب،
      // وبلا اسمٍ تخرجُ الشهادةُ باسمِ المنصّةِ لا باسمِ من باعت.
      storeName: s.name || '',
      storePhone: s.phone || '',
      whatsapp: s.whatsapp || '',
      deliveryTiers: tiers,
      localities: await localitiesForStore(s, tiers),
      freeShippingOver: Number(s.free_shipping_over || 0),
      flashPercent: flashActive ? Number(s.flash_percent) : 0,
      flashEndsAt: flashActive ? s.flash_ends_at : null,
      // شرطانِ لا شرطٌ واحد: أن تكونَ التاجرةُ مسجّلةً عند إحدى البوّابتين، وأن
      // تكونَ قد فتحت المفتاحَ بإعداداتِها. كان الشرطُ الأوّلَ وحدَه، فمَن أطفأت
      // المفتاحَ يظلُّ زبائنُها يرون الفيزا ويدفعون بها رغماً عنها.
      cardPaymentEnabled: Boolean(s.card_payment_enabled && (s.lahza_subaccount || s.paytabs_entity_id)),
    });
  } catch (err) {
    next(err);
  }
}

// مشاهدات حيّة حقيقية لكل منتج (بالذاكرة): طوابع زمنية لآخر 30 دقيقة — دليل
// اجتماعي صادق "X شاهدوه مؤخراً" بلا أي تخزين دائم ولا أرقام مزيفة.
const VIEW_WINDOW = 30 * 60 * 1000;
const productViews = new Map(); // productId -> [timestamps]
function recordView(id) {
  const now = Date.now();
  const list = (productViews.get(id) || []).filter((t) => now - t < VIEW_WINDOW);
  list.push(now);
  if (list.length > 500) list.shift();
  productViews.set(id, list);
  if (productViews.size > 5000) productViews.delete(productViews.keys().next().value); // سقف أمان للذاكرة
  return list.length;
}

// منتجات متعدّدة بطلب واحد (?ids=1,2,3) — تستخدمها المفضّلة لجلب السعر/المخزون الحالي
// لكل قطعة. كانت تُرسل طلباً منفصلاً لكل قطعة، فمفضّلة من 20 قطعة = 20 طلباً.
// المعرّفات غير الصالحة أو المتاجر غير الفعّالة تُتجاهل بهدوء (لا خطأ) — الواجهة
// تتعامل مع النقص أصلاً بعرض اللقطة المحفوظة محلياً.
const MAX_IDS = 50; // سقف يمنع استعلاماً ضخماً من رابط مُلفَّق
export async function getProductsByIds(req, res, next) {
  try {
    // معرّفُ المنتجِ نصُّ UUID لا رقم. كان يُحوَّلُ بـNumber فيصيرُ NaN ويسقطُ
    // كلُّه، فتردُّ النقطةُ قائمةً فارغةً دائماً — واللوك بوكُ صورةٌ بلا قطعةٍ
    // ولا نقطة، بلا رسالةِ خطأٍ تشرحُ لماذا.
    // نُصفّي بصيغةِ UUID قبلَ الاستعلام: نصٌّ غيرُ صالحٍ يُفشِلُ التحويلَ بالقاعدة.
    const ids = String(req.query.ids || '')
      .split(',')
      .map((x) => x.trim())
      .filter((x) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(x))
      .slice(0, MAX_IDS);
    if (ids.length === 0) return res.json({ products: [] });
    const active = activeStoreSql('u');
    const result = await query(`${PRODUCT_SELECT} WHERE p.id = ANY($1::uuid[]) AND ${active}`, [ids]);
    res.json({ products: result.rows.map(mapProduct) });
  } catch (err) {
    next(err);
  }
}

export async function getProductById(req, res, next) {
  const { id } = req.params;
  try {
    const active = activeStoreSql('u');
    const result = await query(`${PRODUCT_SELECT} WHERE p.id = $1 AND ${active}`, [id]);
    const product = result.rows[0];
    if (!product) return res.status(404).json({ error: 'المنتج غير موجود.' });
    const viewing = recordView(id);

    const reviews = await query(
      'SELECT id, author_name, rating, comment, image_url, created_at FROM reviews WHERE product_id = $1 ORDER BY created_at DESC LIMIT 50',
      [id]
    );

    // كم زبونة تنتظر توفّر هذا المنتج (طلبات لم تُحوّل بعد) — إثبات طلب للزائر عند نفاده
    const waiting = await query(
      "SELECT COUNT(*)::int AS c FROM stock_requests WHERE product_id = $1 AND order_id IS NULL",
      [id]
    );

    res.json({
      product: mapProduct(product),
      waitingCount: waiting.rows[0]?.c || 0,
      viewing, // عدد من شاهدوا المنتج خلال آخر 30 دقيقة (حقيقي، بالذاكرة)
      reviews: reviews.rows.map((r) => ({
        id: r.id,
        authorName: r.author_name,
        rating: r.rating,
        comment: r.comment,
        imageUrl: r.image_url || '',
        createdAt: r.created_at,
      })),
    });
  } catch (err) {
    next(err);
  }
}

// منتجات فئة معيّنة. مع ?store=slug تُحصر بمتجر واحد (تفادي خلط منتجات المتاجر)،
// وبدونه تشمل كل المتاجر الفعّالة (تصفّح ماركت بازارا).
export async function getByCategory(req, res, next) {
  const { cat } = req.params;
  const storeSlug = (req.query.store || '').trim();
  // المدمجة + ما عرّفه المدير: بلا هذا تُرفض فئة المنصّة الجديدة كأنها غير صالحة
  const settings = await query('SELECT platform_categories FROM site_settings WHERE id = 1');
  const platformExtra = (settings.rows[0]?.platform_categories?.extra || []).map((c) => c.key);
  const builtin = [...BUILTIN_CATS, ...platformExtra];
  try {
    const active = activeStoreSql('u');
    // فئة مخصّصة (غير الأصلية):
    if (!builtin.includes(cat)) {
      if (storeSlug) {
        // ضمن متجر محدّد يملك هذه الفئة (تجربة داخل المتجر)
        const sc = await query('SELECT custom_categories FROM stores WHERE slug = $1', [storeSlug]);
        const cats = Array.isArray(sc.rows[0]?.custom_categories) ? sc.rows[0].custom_categories : [];
        if (!cats.some((c) => c && c.key === cat)) return res.status(400).json({ error: 'فئة غير صالحة.' });
        const rc = await query(
          `${PRODUCT_SELECT} WHERE p.category = ANY($1::text[]) AND s.slug = $2 AND ${active} ORDER BY p.featured DESC, p.created_at DESC LIMIT 60`,
          [categoryAliases(cat), storeSlug]
        );
        return res.json({ category: cat, products: rc.rows.map(mapProduct) });
      }
      // بلا متجر (الموقع العام): نتحقق أنها فئة مخصّصة لدى أي متجر فعّال، ثم نعرض
      // منتجاتها من كل المتاجر — فتُعامَل كفئة بازارا الأصلية بالضبط.
      const exists = await query(
        `SELECT 1 FROM stores s JOIN users u ON u.id = s.user_id
         WHERE ${active} AND s.custom_categories @> $1::jsonb LIMIT 1`,
        [JSON.stringify([{ key: cat }])]
      );
      if (!exists.rows.length) return res.status(400).json({ error: 'فئة غير صالحة.' });
      const rc = await query(
        `${PRODUCT_SELECT} WHERE p.category = ANY($1::text[]) AND ${active} ORDER BY p.featured DESC, p.created_at DESC LIMIT 60`,
        [categoryAliases(cat)]
      );
      return res.json({ category: cat, products: rc.rows.map(mapProduct) });
    }
    // فئة منصّة: قطعها بفئتها نفسها، وقطع فئات التاجرات المربوطة بها (platform_category)
    // — «كعب سهرة» بمتجرٍ و«كعب عالي» بآخر يصلان معاً إلى «كعب عالي» بالموقع العام.
    let r;
    if (storeSlug) {
      r = await query(
        `${PRODUCT_SELECT} WHERE (p.category = ANY($1::text[]) OR p.platform_category = $3) AND s.slug = $2 AND ${active} ORDER BY p.featured DESC, p.created_at DESC LIMIT 60`,
        [categoryAliases(cat), storeSlug, cat]
      );
    } else {
      r = await query(
        `${PRODUCT_SELECT} WHERE (p.category = ANY($1::text[]) OR p.platform_category = $2) AND ${active} ORDER BY p.featured DESC, p.created_at DESC LIMIT 60`,
        [categoryAliases(cat), cat]
      );
    }
    res.json({ category: cat, products: r.rows.map(mapProduct) });
  } catch (err) {
    next(err);
  }
}

// بحث شامل (أسلوب المتاجر الكبرى): منتجات بالاسم/الوصف/اللون + متاجر بالاسم.
// تمرير ?store=slug يحصر النتائج بمنتجات ذلك المتجر (بحث داخل متجر مشترِكة)
export async function searchProducts(req, res, next) {
  const q = String(req.query.q || '').trim().slice(0, 60);
  const storeSlug = String(req.query.store || '').trim().slice(0, 60);
  if (q.length < 2) return res.json({ products: [], stores: [] });
  try {
    const active = activeStoreSql('u');
    const like = `%${q}%`;
    // تطابق الاسم يتقدّم على تطابق الوصف/اللون، ثم الأحدث
    const r = storeSlug
      ? await query(
          `${PRODUCT_SELECT} WHERE ${active} AND s.slug = $2 AND (p.name ILIKE $1 OR p.description ILIKE $1 OR p.color ILIKE $1)
           ORDER BY (p.name ILIKE $1) DESC, p.created_at DESC LIMIT 30`,
          [like, storeSlug]
        )
      : await query(
          `${PRODUCT_SELECT} WHERE ${active} AND (p.name ILIKE $1 OR p.description ILIKE $1 OR p.color ILIKE $1)
           ORDER BY (p.name ILIKE $1) DESC, p.created_at DESC LIMIT 30`,
          [like]
        );
    // المتاجر المطابقة تظهر بالبحث الشامل فقط (لا معنى لها داخل متجر واحد)
    const sr = storeSlug
      ? { rows: [] }
      : await query(
          `SELECT s.slug, s.name, s.logo_url FROM stores s JOIN users u ON u.id = s.user_id
           WHERE ${active} AND s.name ILIKE $1 ORDER BY s.created_at DESC LIMIT 4`,
          [like]
        );
    res.json({
      products: r.rows.map(mapProduct),
      stores: sr.rows.map((s) => ({ slug: s.slug, name: s.name, logoUrl: s.logo_url || '' })),
    });
  } catch (err) {
    next(err);
  }
}

// كل القطع المخفّضة عبر المتاجر الفعّالة (لصفحة "العروض")
export async function getOffers(_req, res, next) {
  try {
    const active = activeStoreSql('u');
    const r = await query(
      `${PRODUCT_SELECT} WHERE p.old_price IS NOT NULL AND p.old_price > p.price AND ${active} ORDER BY p.created_at DESC LIMIT 60`
    );
    // mapProduct يلغي الخصم المنتهي زمنياً → نُبقي ما يزال مخفّضاً فعلاً
    const products = r.rows.map(mapProduct).filter((p) => p.oldPrice && p.oldPrice > p.price);
    res.set('Cache-Control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=300');
    res.json({ products });
  } catch (err) {
    next(err);
  }
}

// ريلز: منتجات الفيديو (تصفّح عمودي عصري). ?store=slug → ريلز متجر واحد فقط.
const REELS_PAGE = 40;
export async function getReels(req, res, next) {
  try {
    const active = activeStoreSql('u');
    const slug = (req.query.store || '').trim();
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const params = [];
    let sql = `${PRODUCT_SELECT} WHERE p.video_url IS NOT NULL AND p.video_url <> '' AND ${active}`;
    if (slug) { params.push(slug); sql += ` AND s.slug = $${params.length}`; } // ريلز متجر واحد
    // فلتر "مقاسي": ريلز المنتجات التي تحمل هذا المقاس (عمود size مفصول بفواصل).
    // نطبّع بحذف المسافات ونطابق داخل القائمة (ILIKE)، ونُعقّم المدخل لأبجدي-رقمي فقط.
    const size = String(req.query.size || '').trim().replace(/[^a-zA-Z0-9]/g, '');
    if (size) {
      params.push(size);
      sql += ` AND (',' || replace(p.size, ' ', '') || ',') ILIKE ('%,' || $${params.length} || ',%')`;
    }
    sql += ` ORDER BY p.featured DESC, p.created_at DESC`;
    params.push(REELS_PAGE); sql += ` LIMIT $${params.length}`;
    params.push(offset); sql += ` OFFSET $${params.length}`;
    const r = await query(sql, params);
    res.set('Cache-Control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=300');
    // الريلز وحدها تعرض شعار المتجر (أفاتار صغير) → نُرسل شعار كل متجر كما هو
    // (Cloudinary أو base64) ليظهر لكل المتاجر. كان الشرط السابق يحذف شعارات base64
    // فتختفي شعارات بعض المتاجر بالريلز.
    res.json({
      products: r.rows.map((row) => ({ ...mapProduct(row), storeLogo: row.store_logo || '' })),
      hasMore: r.rows.length === REELS_PAGE,
    });
  } catch (err) {
    next(err);
  }
}

// صف ستوريات السوق العام: المتاجر الفعّالة التي لديها ستوريات حالية (للصفحة الرئيسية)
export async function getStoriesFeed(_req, res, next) {
  try {
    const active = activeStoreSql('u');
    const r = await query(
      `SELECT st.id, st.media_url, st.media_type, st.product_id, st.caption, st.views, st.created_at,
              s.slug AS store_slug, s.name AS store_name, s.logo_url AS store_logo, s.whatsapp AS store_whatsapp
       FROM stories st
       JOIN stores s ON s.id = st.store_id
       JOIN users u ON u.id = s.user_id
       WHERE st.expires_at > now() AND ${active}
       ORDER BY s.id, st.created_at ASC`
    );
    // نجمّع الستوريات حسب المتجر
    const byStore = new Map();
    for (const row of r.rows) {
      if (!byStore.has(row.store_slug)) {
        byStore.set(row.store_slug, {
          slug: row.store_slug, name: row.store_name, logoUrl: row.store_logo || '', whatsapp: row.store_whatsapp || '',
          stories: [],
        });
      }
      byStore.get(row.store_slug).stories.push(mapStory(row));
    }
    res.set('Cache-Control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=300');
    res.json({ feed: [...byStore.values()].slice(0, 30) });
  } catch (err) {
    next(err);
  }
}

// عدّاد زيارات المتجر — يُستدعى مرّة لكل جلسة زائر (يُمنع التكرار على العميل).
// يدعم الروابط القديمة للمتاجر المعاد تسميتها. أي خطأ لا يزعج الزائر.
export async function trackStoreVisit(req, res) {
  try {
    const slug = String(req.params.slug || '').trim();
    if (slug) {
      await query('UPDATE stores SET views = COALESCE(views, 0) + 1 WHERE slug = $1 OR $1 = ANY(old_slugs)', [slug]);
    }
  } catch { /* غير حرج */ }
  res.json({ ok: true });
}

export async function addReview(req, res, next) {
  const { id } = req.params;
  const { authorName, rating, comment } = req.body;
  // تحقّق من المدخلات: اسم غير فارغ + تقييم صحيح بين 1 و5
  const name = (authorName || '').trim();
  const stars = Number(rating);
  if (!name || name.length > 60) return res.status(400).json({ error: 'الاسم مطلوب.' });
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) return res.status(400).json({ error: 'تقييم غير صالح.' });
  // صورة اختيارية: رابط http(s) أو data URL لصورة فقط، بحدّ معقول للطول
  let imageUrl = typeof req.body.imageUrl === 'string' ? req.body.imageUrl.trim() : '';
  if (imageUrl && !/^(https?:\/\/|data:image\/)/i.test(imageUrl)) imageUrl = '';
  imageUrl = imageUrl.slice(0, 2000);
  try {
    // المنتج المخفيّ إدارياً محجوب عن الزوّار، فلا يقبل تقييمات جديدة أيضاً —
    // وإلا بقي بابٌ خلفيّ يتفاعل معه الزوّار وهو مُخفى.
    const exists = await query('SELECT id, store_id, name FROM products WHERE id = $1 AND hidden_at IS NULL', [id]);
    if (exists.rows.length === 0) return res.status(404).json({ error: 'المنتج غير موجود.' });
    const product = exists.rows[0];

    const result = await query(
      'INSERT INTO reviews (product_id, author_name, rating, comment, image_url) VALUES ($1, $2, $3, $4, $5) RETURNING id, author_name, rating, comment, image_url, created_at',
      [id, name, stars, (comment || '').trim().slice(0, 500), imageUrl]
    );
    const r = result.rows[0];
    clearPublicCache(); // صفحة القطعة مكاشة 15ث — التقييم الجديد يظهر فوراً
    res.status(201).json({
      review: { id: r.id, authorName: r.author_name, rating: r.rating, comment: r.comment, imageUrl: r.image_url || '', createdAt: r.created_at },
    });

    // إشعار المالك بتقييم جديد (بالخلفية)
    notifyStoreOwner(product.store_id, {
      type: 'stockRequest',
      title: `⭐ تقييم جديد (${stars}/5) — ${product.name}`,
      body: `${name}${(comment || '').trim() ? `: ${(comment || '').trim().slice(0, 80)}` : ''}`,
      url: '/dashboard?tab=myProducts',
    });
  } catch (err) {
    next(err);
  }
}
