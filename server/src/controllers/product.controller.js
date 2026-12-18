import { query } from '../config/db.js';
import { productPath } from '../utils/media.js';
import { pingIndexNow } from '../utils/indexnow.js';
import { alertOwnerOnRestock } from './stockRequest.controller.js';
import { normalizeCategory } from '../utils/category.js';
import { departmentOf, platformCategoryOf, loadPlatformExtra, normDept } from '../utils/department.js';
// كتالوجُ البائعةِ الآليّةِ مكشوفٌ بذاكرةِ الخادمِ دقيقتين. دقيقتانِ تكفيانِ
// لتبيعَ نمرةً حذفتْها التاجرةُ للتوّ — فنمسحُه متى لمسَت قطعةً، ولا ننتظرُ
// انتهاءَ المهلة.
import { clearCatalog } from '../utils/salesAgent.js';
import { clearPublicCache } from '../middleware/cache.js';
import { describeProduct, visionEnabled } from '../utils/productVision.js';

async function getUserStore(userId) {
  const r = await query('SELECT id, slug, custom_categories FROM stores WHERE user_id = $1', [userId]);
  return r.rows[0] || null;
}

// قسم المنتج وفئة المنصّة التي يقع تحتها — من فئته، بفئات المنصّة وفئات هذا المتجر
async function catInfoFor(store, category) {
  const ctx = { storeCustom: store.custom_categories, platformExtra: await loadPlatformExtra() };
  return { dept: departmentOf(category, ctx), plat: platformCategoryOf(category, ctx) };
}

export async function listMyProducts(req, res, next) {
  try {
    const store = await getUserStore(req.user.id);
    if (!store) return res.status(404).json({ error: 'لا يوجد متجر.' });

    const result = await query(
      `SELECT * FROM products WHERE store_id = $1 ORDER BY featured DESC, created_at DESC LIMIT 2000`,
      [store.id]
    );
    res.json({ products: result.rows.map(mapOwnerProduct) });
  } catch (err) {
    next(err);
  }
}

export async function createProduct(req, res, next) {
  const p = normalizeBody(req.body);
  try {
    const store = await getUserStore(req.user.id);
    if (!store) return res.status(404).json({ error: 'لا يوجد متجر.' });

    const ci = await catInfoFor(store, p.category);
    const result = await query(
      `INSERT INTO products
         (store_id, name, price, cost, old_price, description, size, color, category, image_url, images, stock, featured, video_url, size_stock, sale_ends_at, color_stock, color_images, department, platform_category)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
       RETURNING *`,
      [store.id, p.name, p.price, p.cost, p.oldPrice, p.description, p.size, p.color, p.category, p.imageUrl, p.images, p.stock, p.featured, p.videoUrl, JSON.stringify(p.sizeStock), p.saleEndsAt, JSON.stringify(p.colorStock), JSON.stringify(p.colorImages), ci.dept, ci.plat]
    );

    const product = result.rows[0];
    clearCatalog(store.id);   // قطعةٌ جديدةٌ: تعرفُها البائعةُ من أوّلِ رسالة
    pingIndexNow([
      `${process.env.PUBLIC_SITE_URL}/store/${store.slug}`,
      `${process.env.PUBLIC_SITE_URL}${productPath(store.slug, product.id)}`,
    ]);
    res.status(201).json({ product: mapOwnerProduct(product) });
  } catch (err) {
    next(err);
  }
}

export async function updateProduct(req, res, next) {
  const { id } = req.params;
  const p = normalizeBody(req.body);
  try {
    const store = await getUserStore(req.user.id);
    if (!store) return res.status(404).json({ error: 'لا يوجد متجر.' });

    const owns = await query('SELECT id FROM products WHERE id = $1 AND store_id = $2', [id, store.id]);
    if (owns.rows.length === 0) {
      return res.status(404).json({ error: 'المنتج غير موجود أو لا تملك صلاحية تعديله.' });
    }

    const ci = await catInfoFor(store, p.category);
    const result = await query(
      `UPDATE products SET
         name=$1, price=$2, cost=$19, old_price=$3, description=$4, size=$5, color=$6,
         category=$7, image_url=$8, images=$9, stock=$10, featured=$11, video_url=$12, size_stock=$13, sale_ends_at=$14, color_stock=$15, color_images=$16, department=$20, platform_category=$21, updated_at=now()
       WHERE id=$17 AND store_id=$18
       RETURNING *`,
      [p.name, p.price, p.oldPrice, p.description, p.size, p.color, p.category, p.imageUrl, p.images, p.stock, p.featured, p.videoUrl, JSON.stringify(p.sizeStock), p.saleEndsAt, JSON.stringify(p.colorStock), JSON.stringify(p.colorImages), id, store.id, p.cost, ci.dept, ci.plat]
    );
    clearCatalog(store.id);   // سعرٌ أو نمرةٌ أو لونٌ تغيّر: البائعةُ تقرأُه الآنَ لا بعدَ دقيقتين
    res.json({ product: mapOwnerProduct(result.rows[0]) });
    // تنبيه استباقي (بالخلفية): لو رجع متغيّرٌ تنتظره زبونة متوفّراً، نُشعر المالكة لتبلّغها
    alertOwnerOnRestock(id).catch(() => {});
  } catch (err) {
    next(err);
  }
}

// إخفاءُ قطعةٍ عن الزبائن أو إظهارُها — تبقى بلوحتها كما هي (صورُها ومخزونُها
// وتعديلُها)، لكنّها تغيبُ عن المتجرِ والبحثِ والفئاتِ والبائعةِ الآليّةِ وخريطةِ
// الموقعِ ولا يُطلَبُ منها شيء. لقطعةٍ موسميّة، أو نفدت مؤقّتاً، أو للتصوير فقط.
// يستعملُ عمودَ الإخفاءِ الإداريّ نفسَه لأنّ كلَّ استعلامٍ عامٍّ يحترمُه أصلاً؛
// والفرقُ أنّ إخفاءَ التاجرةِ بلا سبب، وإخفاءُ الإدارةِ لا يُرفَعُ من هنا.
export async function setProductVisibility(req, res, next) {
  const { id } = req.params;
  const hide = req.body?.hidden === true;
  try {
    const store = await getUserStore(req.user.id);
    if (!store) return res.status(404).json({ error: 'لا يوجد متجر.' });

    const cur = await query('SELECT hidden_at, hidden_reason FROM products WHERE id = $1 AND store_id = $2', [id, store.id]);
    const row = cur.rows[0];
    if (!row) return res.status(404).json({ error: 'المنتج غير موجود أو لا تملك صلاحية تعديله.' });
    if (row.hidden_at && String(row.hidden_reason || '').trim()) {
      return res.status(403).json({ error: 'هذا المنتج مخفيّ من إدارة بازارا، ولا يمكن إظهاره من هنا.' });
    }

    const result = await query(
      hide
        ? `UPDATE products SET hidden_at = COALESCE(hidden_at, now()), hidden_reason = '', hidden_by = $3
             WHERE id = $1 AND store_id = $2 RETURNING *`
        : `UPDATE products SET hidden_at = NULL, hidden_reason = '', hidden_by = NULL
             WHERE id = $1 AND store_id = $2 RETURNING *`,
      hide ? [id, store.id, req.user.id] : [id, store.id]
    );
    clearCatalog(store.id);   // البائعةُ لا تعرضُ قطعةً أُخفيت، وتعرفُ التي ظهرت فوراً
    clearPublicCache();       // ولا ينتظرُ المتجرُ نصفَ دقيقةٍ ليُسقِطَها أو يُعيدَها
    res.json({ product: mapOwnerProduct(result.rows[0]) });
  } catch (err) {
    next(err);
  }
}

export async function deleteProduct(req, res, next) {
  const { id } = req.params;
  try {
    const store = await getUserStore(req.user.id);
    if (!store) return res.status(404).json({ error: 'لا يوجد متجر.' });

    const result = await query('DELETE FROM products WHERE id = $1 AND store_id = $2 RETURNING id', [id, store.id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'المنتج غير موجود أو لا تملك صلاحية حذفه.' });
    }
    clearCatalog(store.id);   // قطعةٌ محذوفةٌ لا تُعرَضُ على زبونةٍ بعدَ حذفِها
    res.json({ message: 'تم حذف المنتج.', id });
  } catch (err) {
    next(err);
  }
}

// كمية المخزون لكل مقاس: نقبل فقط المقاسات الموجودة فعلاً ضمن size، وقيمة عددية ≥ 0
function normalizeSizeStock(raw, sizeStr) {
  if (!raw || typeof raw !== 'object') return {};
  const validSizes = new Set((sizeStr || '').split(',').map((s) => s.trim()).filter(Boolean));
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k).trim();
    if (!validSizes.has(key)) continue; // نتجاهل مقاسات غير مختارة
    const n = parseInt(v, 10);
    if (Number.isFinite(n) && n >= 0) out[key] = n;
  }
  return out;
}

// مخزون لكل لون ثم نمرة: { "أسود": {"38": 3}, ... } — قيم عددية ≥ 0
function normalizeColorStock(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  for (const [color, sizes] of Object.entries(raw)) {
    const cname = String(color).trim().slice(0, 50);
    if (!cname || !sizes || typeof sizes !== 'object') continue;
    const inner = {};
    for (const [sz, qty] of Object.entries(sizes)) {
      const sname = String(sz).trim().slice(0, 20);
      const n = parseInt(qty, 10);
      if (sname && Number.isFinite(n) && n >= 0) inner[sname] = n;
    }
    if (Object.keys(inner).length) out[cname] = inner;
  }
  return out;
}

function normalizeBody(b) {
  const oldPrice = b.oldPrice === '' || b.oldPrice == null ? null : Number(b.oldPrice);
  const stock = b.stock === '' || b.stock == null ? null : parseInt(b.stock, 10);
  const colorStock = normalizeColorStock(b.colorStock);
  const usingColorStock = Object.keys(colorStock).length > 0;

  // عند استخدام المخزون لكل لون: نشتقّ الألوان والمقاسات والمخزون المجمّع لكل مقاس
  // (للحفاظ على عمل الفلاتر والبحث والمؤشّرات القديمة)
  let size = b.size || '';
  let color = b.color || '';
  let sizeStock;
  if (usingColorStock) {
    color = Object.keys(colorStock).join(',');
    const sizeSet = new Set();
    const agg = {};
    for (const sizes of Object.values(colorStock)) {
      for (const [sz, qty] of Object.entries(sizes)) {
        sizeSet.add(sz);
        agg[sz] = (agg[sz] || 0) + qty;
      }
    }
    size = [...sizeSet].join(',');
    sizeStock = agg;
  } else {
    sizeStock = normalizeSizeStock(b.sizeStock, size);
  }

  return {
    name: b.name,
    price: Number(b.price),
    // سعر التكلفة: فارغ = غير محدَّد (لا نفترض صفراً كي لا يظهر ربح وهمي)
    cost: b.cost === '' || b.cost == null ? null : Number(b.cost),
    oldPrice,
    description: b.description || '',
    size,
    color,
    category: normalizeCategory(b.category),
    imageUrl: b.imageUrl || '',
    images: Array.isArray(b.images) ? b.images.filter(Boolean).slice(0, 6) : [],
    stock,
    featured: Boolean(b.featured),
    videoUrl: typeof b.videoUrl === 'string' ? b.videoUrl.trim().slice(0, 2000) : '',
    sizeStock,
    colorStock,
    colorImages: sanitizeColorImages(b.colorImages),
    saleEndsAt: (() => { const d = b.saleEndsAt ? new Date(b.saleEndsAt) : null; return d && !isNaN(d) ? d : null; })(),
  };
}

// تنقية صور الألوان: {"أسود": ["url1","url2"], ...} — حتى 4 صور لكل لون
function sanitizeColorImages(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  for (const [color, arr] of Object.entries(raw)) {
    if (!Array.isArray(arr)) continue;
    const imgs = arr.filter((u) => typeof u === 'string' && u.trim()).map((u) => u.trim().slice(0, 2000)).slice(0, 4);
    if (imgs.length) out[String(color).slice(0, 50)] = imgs;
  }
  return out;
}

// مُهيّئ خاص بالمالك: mapProduct مشترك مع الواجهات العامة (الرئيسية وصفحة المتجر
// والمساعد)، فلا يجوز أن يحمل سعر التكلفة — وإلا رآه الزبون بردّ الـAPI. نضيفه هنا
// فقط بمسارات المالك الثلاثة.
// المخفيّ نوعان: أخفته التاجرةُ بنفسها (بلا سبب) فتُظهره متى شاءت، أو أخفته
// الإدارةُ (والسببُ عندها إلزاميّ) فلا تملكُ هي إظهاره — يُعرَضُ لها السببُ فقط.
export function mapOwnerProduct(p) {
  const hidden = Boolean(p.hidden_at);
  const byAdmin = hidden && Boolean(String(p.hidden_reason || '').trim());
  return {
    ...mapProduct(p),
    cost: p.cost != null ? Number(p.cost) : null,
    hidden,
    hiddenByAdmin: byAdmin,
    ...(byAdmin ? { hiddenReason: p.hidden_reason } : {}),
  };
}

export function mapProduct(p) {
  // العرض المؤقّت: إن انتهى وقته يعود السعر الأصلي تلقائياً (بلا خصم)
  let price = Number(p.price);
  let oldPrice = p.old_price != null ? Number(p.old_price) : null;
  const saleEnds = p.sale_ends_at ? new Date(p.sale_ends_at) : null;
  const saleActive = saleEnds && saleEnds > new Date();
  if (saleEnds && !saleActive && oldPrice && oldPrice > price) {
    price = oldPrice; // انتهى العرض → السعر الأصلي
    oldPrice = null;
  }
  // اسم الفئة الظاهر: مخصّصة → اسمها من إعدادات المتجر؛ أصلية مُعاد تسميتها → اسمها المخصّص.
  // (فارغ للأصلية غير المعدّلة → العميل يترجمها) — حتى تتصرّف الفئات الجديدة مثل الأصلية تماماً.
  let categoryName = '';
  // فئةٌ قديمة مخزَّنة (kids/women/…) تُقرأ بقيمتها الحالية، وإلا لا تطابق أي
  // زرّ فئة في الواجهة فتختفي منتجاتها تحته.
  const category = normalizeCategory(p.category);
  const customCats = Array.isArray(p.store_custom_categories) ? p.store_custom_categories : [];
  const cc = customCats.find((c) => c && c.key === category);
  if (cc) categoryName = cc.name || '';
  if (!categoryName && p.store_category_meta && typeof p.store_category_meta === 'object') {
    const m = p.store_category_meta[category];
    if (m && m.name) categoryName = m.name;
  }
  return {
    id: p.id,
    name: p.name,
    price,
    oldPrice,
    saleEndsAt: saleActive ? p.sale_ends_at : null,
    description: p.description,
    size: p.size,
    color: p.color,
    category,
    categoryName,
    department: normDept(p.department),
    // فئة المنصّة التي تقع تحتها القطعة (رابط «فئة» بالموقع العام، و«مقترحات لكِ»)
    platformCategory: p.platform_category || '',
    imageUrl: p.image_url,
    images: p.images || [],
    videoUrl: p.video_url || '',
    stock: p.stock, // null = متوفّر دائماً
    soldCount: p.sold_count != null ? Number(p.sold_count) : 0, // عدد القطع المباعة (دليل اجتماعي)
    sizeStock: p.size_stock && typeof p.size_stock === 'object' ? p.size_stock : {},
    colorStock: p.color_stock && typeof p.color_stock === 'object' ? p.color_stock : {},
    colorImages: p.color_images && typeof p.color_images === 'object' ? p.color_images : {},
    featured: p.featured,
    ratingAvg: p.rating_avg != null ? Math.round(Number(p.rating_avg) * 10) / 10 : 0,
    ratingCount: p.rating_count != null ? Number(p.rating_count) : 0,
    storeSlug: p.store_slug,
    storeName: p.store_name,
    // ملاحظة: storeLogo لا يُرسَل هنا (قد يكون ثقيلاً وغير مستخدم بالقوائم) — يُضاف في الريلز فقط عند الحاجة
    storeWhatsapp: p.store_whatsapp || '',
    storeInstagram: p.store_instagram || '',
    storePhone: p.store_phone || '',
    storeSizeChart: p.store_size_chart && typeof p.store_size_chart === 'object' ? p.store_size_chart : {},
    storeReturnPolicy: p.store_return_policy || '',
    // بكسلات تمويل المتجر — للهبوط المباشر على صفحة المنتج من إعلان مموّل
    storeFbPixel: p.store_fb_pixel || '',
    storeTiktokPixel: p.store_tiktok_pixel || '',
    storeGaId: p.store_ga_id || '',
    createdAt: p.created_at,
  };
}

// «منتجٌ من صورة» — اقتراحُ الاسمِ والوصفِ والفئةِ والألوانِ من صورةِ القطعة.
// لا يحفظُ شيئاً: يعبّئُ النموذجَ والتاجرةُ تراجعُ ثمّ تحفظ.
export async function aiFillProduct(req, res, next) {
  try {
    const store = await getUserStore(req.user.id);
    if (!store) return res.status(404).json({ error: 'لا يوجد متجر.' });
    if (!visionEnabled()) return res.status(503).json({ error: 'الميزة غير مفعّلة حالياً.' });
    const { imageUrl, categories, lang } = req.body || {};
    if (!imageUrl) return res.status(400).json({ error: 'ارفعي صورة القطعة أوّلاً.' });
    try {
      const out = await describeProduct({ imageUrl, categories, lang });
      res.json(out);
    } catch (e) {
      if (e.status === 400) return res.status(400).json({ error: 'الصورة لازم تكون مرفوعة على بازارا.' });
      if (e.status === 413) return res.status(413).json({ error: 'الصورة كبيرة كثير.' });
      console.warn('⚠️ منتج من صورة فشل:', e.message);
      res.status(502).json({ error: 'ما قدرنا نقرأ الصورة هسّا. جرّبي كمان شوي.' });
    }
  } catch (err) { next(err); }
}
