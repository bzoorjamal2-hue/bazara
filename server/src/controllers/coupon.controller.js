import { query } from '../config/db.js';
import { PHONE9 } from '../utils/phone9.js';
import { saleState } from '../utils/price.js';
import { normalizeCategory } from '../utils/category.js';

async function getUserStore(userId) {
  const r = await query('SELECT id FROM stores WHERE user_id = $1', [userId]);
  return r.rows[0] || null;
}

const num = (v) => Number(v || 0);

function mapCoupon(c) {
  return {
    id: c.id,
    code: c.code,
    type: c.type, // percent | fixed | shipping
    value: Number(c.value),
    minTotal: num(c.min_total),
    maxUses: c.max_uses != null ? Number(c.max_uses) : null,
    usedCount: num(c.used_count),
    expiresAt: c.expires_at,
    active: c.active,
    createdAt: c.created_at,
    // إعداداتُ التحديد
    scope: c.scope || 'all',                                  // all | categories | products
    scopeIds: Array.isArray(c.scope_ids) ? c.scope_ids : [],
    maxDiscount: c.max_discount != null ? Number(c.max_discount) : null,
    startsAt: c.starts_at || null,
    perCustomer: c.per_customer != null ? Number(c.per_customer) : null,
    firstOrderOnly: Boolean(c.first_order_only),
    minItems: num(c.min_items),
    excludeSale: Boolean(c.exclude_sale),
  };
}

// الاستعمالاتُ الجارية: used_count لا يزيدُ إلّا عند تأكيدِ التاجرةِ للطلب، فكان كوبونٌ
// «لعشرةِ أشخاص» يصلحُ لمئةِ طلبٍ ما دامت معلّقة. فنعدُّ معه الطلباتِ التي أخذته ولم
// تُؤكَّدْ بعد: «جديد» كلُّها، و«بانتظارِ الدفع» الحديثةُ فقط (ساعتان — ما تُرِكَ عند البنك
// لا يحجزُ الكوبونَ للأبد).
const IN_FLIGHT = `status = 'new' OR (status = 'pending' AND created_at > now() - interval '2 hours')`;

/** كوبونٌ بعدّادِه الفعليّ: المؤكَّدُ + الجاري — يُمرَّرُ لـ evaluateCoupon */
export async function withLiveUsage(storeId, coupon) {
  if (!coupon || coupon.max_uses == null) return coupon;
  const r = await query(
    `SELECT COUNT(*)::int AS n FROM orders
      WHERE store_id = $1 AND coupon_code = $2 AND NOT stock_applied AND (${IN_FLIGHT})`,
    [storeId, coupon.code]
  );
  return { ...coupon, used_count: Number(coupon.used_count || 0) + (r.rows[0]?.n || 0) };
}

/**
 * بعد إدخالِ الطلب: هل بقيَ الكوبونُ ضمنَ حدِّه وهذا الطلبُ محسوبٌ معه؟
 * الفحصُ قبلَ الإدخالِ وحدَه لا يكفي — طلبانِ متزامنانِ يريانِ نفسَ العدد فيمرّان.
 * أمّا بعد الإدخال فكلُّ طلبٍ يرى من سبقه، فلا يتجاوزُ الحدَّ أحد (وفي التزاحمِ النادرِ
 * على آخرِ مقعدٍ قد يُرفَضُ الاثنان فيعيدُ الزبونُ المحاولة — ولا يُقبَلُ زائد).
 */
export async function couponStillWithinLimit(storeId, code, phone = '') {
  const c = await query('SELECT * FROM coupons WHERE store_id = $1 AND code = $2', [storeId, code]);
  const coupon = c.rows[0];
  if (!coupon) return true;
  if (coupon.max_uses != null) {
    const live = await withLiveUsage(storeId, coupon);
    if (Number(live.used_count) > Number(coupon.max_uses)) return false;
  }
  // وكذلك حدُّ الزبونةِ الواحدة: طلبانِ متزامنانِ من نفسِ الرقمِ لا يتجاوزانِه
  const cc = await couponCustomerCheck(storeId, coupon, phone, { includeSelf: true });
  return cc.ok;
}

export const COUPON_MAXED_MSG = 'خلص عدد استعمالات هذا الكوبون. شيليه من السلّة وكمّلي الطلب.';

// رسائلُ الرفضِ للزبونة — تُرجَعُ من الطلبِ نفسِه إن تغيّرَ شيءٌ بين السلّةِ والتأكيد
export const COUPON_REASON_MSG = {
  invalid: 'الكوبون مش صالح. شيليه من السلّة وكمّلي الطلب.',
  expired: 'الكوبون انتهت صلاحيته. شيليه من السلّة وكمّلي الطلب.',
  notStarted: 'الكوبون لسا ما بلّش. جرّبيه بموعده.',
  maxed: COUPON_MAXED_MSG,
  min: 'مجموع الطلب أقل من الحدّ الأدنى لهذا الكوبون.',
  scope: 'الكوبون ما بيشمل القطع الي بسلّتك.',
  minItems: 'الكوبون بدّه عدد قطع أكثر من الي بسلّتك.',
  perCustomer: 'استعملتِ هذا الكوبون قبل هيك بالعدد المسموح.',
  firstOrder: 'هذا الكوبون لأوّل طلب بس.',
};

// القطعُ التي يشملُها الكوبون: كلُّ القطع، أو فئاتٌ مختارة، أو قطعٌ بعينِها — وبلا
// القطعِ التي عليها عرضٌ إن طلبت التاجرةُ ذلك (كي لا يُجمَعَ خصمانِ على قطعةٍ واحدة).
function eligibleLines(coupon, lines) {
  const ids = new Set((Array.isArray(coupon.scope_ids) ? coupon.scope_ids : []).map(String));
  return lines.filter((l) => {
    if (coupon.exclude_sale && l.onSale) return false;
    if (coupon.scope === 'categories') return ids.has(String(l.category || ''));
    if (coupon.scope === 'products') return ids.has(String(l.id));
    return true;
  });
}

/**
 * يحسبُ الكوبونَ على سلّة. ctx: { subtotal, lines: [{ id, category, price, qty, onSale }] }
 * (رقمٌ وحدَه يُقبَلُ كمجموعٍ لسلّةٍ بلا تفاصيل — يصلحُ للكوبونِ العامّ فقط).
 * @returns {{ ok: true, discount, freeShipping } | { ok: false, reason, ... }}
 */
export function evaluateCoupon(coupon, ctx) {
  const c = typeof ctx === 'number' ? { subtotal: ctx, lines: null } : (ctx || {});
  const subtotal = num(c.subtotal);
  if (!coupon || !coupon.active) return { ok: false, reason: 'invalid' };
  const now = new Date();
  if (coupon.starts_at && new Date(coupon.starts_at) > now) return { ok: false, reason: 'notStarted', startsAt: coupon.starts_at };
  if (coupon.expires_at && new Date(coupon.expires_at) < now) return { ok: false, reason: 'expired' };
  if (coupon.max_uses != null && num(coupon.used_count) >= num(coupon.max_uses)) return { ok: false, reason: 'maxed' };
  if (subtotal < num(coupon.min_total)) return { ok: false, reason: 'min', minTotal: num(coupon.min_total) };

  // السلّةُ المشمولة: بلا تفاصيلِ القطعِ لا نعرفُ شيئاً عن الفئاتِ والعروض — فالكوبونُ المحدَّدُ يُرفَض
  const limited = (coupon.scope && coupon.scope !== 'all') || coupon.exclude_sale;
  let base = subtotal;
  let qty = null;
  if (Array.isArray(c.lines)) {
    const lines = eligibleLines(coupon, c.lines);
    base = lines.reduce((s, l) => s + num(l.price) * num(l.qty), 0);
    qty = lines.reduce((s, l) => s + num(l.qty), 0);
  } else if (limited) {
    return { ok: false, reason: 'scope' };
  }
  if (base <= 0) return { ok: false, reason: 'scope' };
  if (num(coupon.min_items) > 0 && qty != null && qty < num(coupon.min_items)) {
    return { ok: false, reason: 'minItems', minItems: num(coupon.min_items) };
  }

  if (coupon.type === 'shipping') return { ok: true, discount: 0, freeShipping: true };
  let discount = coupon.type === 'percent' ? (base * num(coupon.value)) / 100 : num(coupon.value);
  // سقفُ الخصمِ للنسبة: «٢٠٪ لحدّ ٥٠ شيكل» — الكوبونُ لا يصيرُ مكلفاً على السلّاتِ الكبيرة
  if (coupon.type === 'percent' && coupon.max_discount != null && num(coupon.max_discount) > 0) {
    discount = Math.min(discount, num(coupon.max_discount));
  }
  discount = Math.min(discount, base); // لا يتجاوزُ الخصمُ ثمنَ القطعِ المشمولة
  discount = Math.round(discount * 100) / 100;
  return { ok: true, discount, freeShipping: false };
}

// قواعدُ الزبونة (تحتاجُ رقمَها): حدُّ الاستعمالِ لكلِّ زبونة، و«لأوّلِ طلبٍ بس».
// الرقمُ يُقارَنُ بآخرِ تسعِ خانات (059… و+97059… زبونةٌ واحدة).
export async function couponCustomerCheck(storeId, coupon, phone, { includeSelf = false } = {}) {
  const last9 = String(phone || '').replace(/\D/g, '').slice(-9);
  if (!coupon || (!coupon.per_customer && !coupon.first_order_only)) return { ok: true };
  if (last9.length < 9) return { ok: true }; // بلا رقمٍ بعد (السلّة) — يُفحَصُ عند الطلب
  if (coupon.first_order_only) {
    const r = await query(
      `SELECT COUNT(*)::int AS n FROM orders
        WHERE store_id = $1 AND ${PHONE9('customer_phone')} = $2
          AND status IN ('new','confirmed','shipped','delivered')`,
      [storeId, last9]
    );
    // عند إعادةِ الفحصِ بعد الإدخال يكونُ هذا الطلبُ نفسُه محسوباً
    if ((r.rows[0]?.n || 0) > (includeSelf ? 1 : 0)) return { ok: false, reason: 'firstOrder' };
  }
  if (coupon.per_customer) {
    const r = await query(
      `SELECT COUNT(*)::int AS n FROM orders
        WHERE store_id = $1 AND coupon_code = $2 AND ${PHONE9('customer_phone')} = $3
          AND (status IN ('new','confirmed','shipped','delivered') OR (status = 'pending' AND created_at > now() - interval '2 hours'))`,
      [storeId, coupon.code, last9]
    );
    const used = r.rows[0]?.n || 0;
    if (includeSelf ? used > num(coupon.per_customer) : used >= num(coupon.per_customer)) return { ok: false, reason: 'perCustomer' };
  }
  return { ok: true };
}

// ── إدارة الكوبونات (صاحب المتجر) ───────────────────────────────
export async function listMyCoupons(req, res, next) {
  try {
    const store = await getUserStore(req.user.id);
    if (!store) return res.status(404).json({ error: 'لا يوجد متجر.' });
    const r = await query('SELECT * FROM coupons WHERE store_id = $1 ORDER BY created_at DESC', [store.id]);
    res.json({ coupons: r.rows.map(mapCoupon) });
  } catch (err) { next(err); }
}

function normalizeCoupon(b) {
  const type = ['fixed', 'shipping'].includes(b.type) ? b.type : 'percent';
  let value = Number(b.value) || 0;
  if (type === 'percent') value = Math.min(100, Math.max(0, value));
  else if (type === 'shipping') value = 0;           // التوصيلُ المجّانيُّ لا رقمَ له
  else value = Math.max(0, value);
  const intOrNull = (v) => (v === '' || v == null ? null : Math.max(1, parseInt(v, 10) || 0) || null);
  const dateOrNull = (v) => { const d = v ? new Date(v) : null; return d && !isNaN(d) ? d : null; };
  const scope = ['categories', 'products'].includes(b.scope) ? b.scope : 'all';
  const scopeIds = scope === 'all' ? [] : [...new Set((Array.isArray(b.scopeIds) ? b.scopeIds : [])
    .map((x) => String(x || '').trim().slice(0, 80)).filter(Boolean))].slice(0, 300);
  const maxDiscount = type === 'percent' && b.maxDiscount !== '' && b.maxDiscount != null && Number(b.maxDiscount) > 0
    ? Math.round(Number(b.maxDiscount) * 100) / 100 : null;
  return {
    code: String(b.code || '').trim().toUpperCase().slice(0, 40),
    type,
    value,
    minTotal: Math.max(0, Number(b.minTotal) || 0),
    maxUses: intOrNull(b.maxUses),
    expiresAt: dateOrNull(b.expiresAt),
    active: b.active === undefined ? true : Boolean(b.active),
    scope,
    scopeIds,
    maxDiscount,
    startsAt: dateOrNull(b.startsAt),
    perCustomer: intOrNull(b.perCustomer),
    firstOrderOnly: Boolean(b.firstOrderOnly),
    minItems: Math.max(0, Math.min(999, parseInt(b.minItems, 10) || 0)),
    excludeSale: Boolean(b.excludeSale),
  };
}

// خانةٌ فارغةٌ لا تصنعُ كوبوناً بلا عمل: لا قيمة، أو نطاقٌ محدّدٌ بلا شيءٍ مختار، أو بدايةٌ بعد النهاية
function couponProblem(c) {
  if (!c.code) return 'كود الكوبون مطلوب.';
  if (c.type !== 'shipping' && c.value <= 0) return 'قيمة الخصم يجب أن تكون أكبر من صفر.';
  if (c.scope !== 'all' && !c.scopeIds.length) return c.scope === 'products' ? 'اختاري قطعة وحدة على الأقل.' : 'اختاري فئة وحدة على الأقل.';
  if (c.startsAt && c.expiresAt && c.startsAt > c.expiresAt) return 'تاريخ البداية لازم يكون قبل تاريخ الانتهاء.';
  return '';
}

const COUPON_COLS = 'code, type, value, min_total, max_uses, expires_at, active, scope, scope_ids, max_discount, starts_at, per_customer, first_order_only, min_items, exclude_sale';
const couponArgs = (c) => [c.code, c.type, c.value, c.minTotal, c.maxUses, c.expiresAt, c.active,
  c.scope, JSON.stringify(c.scopeIds), c.maxDiscount, c.startsAt, c.perCustomer, c.firstOrderOnly, c.minItems, c.excludeSale];

export async function createCoupon(req, res, next) {
  const c = normalizeCoupon(req.body);
  const bad = couponProblem(c);
  if (bad) return res.status(400).json({ error: bad });
  try {
    const store = await getUserStore(req.user.id);
    if (!store) return res.status(404).json({ error: 'لا يوجد متجر.' });
    const dup = await query('SELECT id FROM coupons WHERE store_id = $1 AND code = $2', [store.id, c.code]);
    if (dup.rows.length) return res.status(409).json({ error: 'هذا الكود مستخدم مسبقاً.' });
    const r = await query(
      `INSERT INTO coupons (store_id, ${COUPON_COLS})
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14,$15,$16) RETURNING *`,
      [store.id, ...couponArgs(c)]
    );
    res.status(201).json({ coupon: mapCoupon(r.rows[0]) });
  } catch (err) { next(err); }
}

export async function updateCoupon(req, res, next) {
  const { id } = req.params;
  const c = normalizeCoupon(req.body);
  const bad = couponProblem(c);
  if (bad) return res.status(400).json({ error: bad });
  try {
    const store = await getUserStore(req.user.id);
    if (!store) return res.status(404).json({ error: 'لا يوجد متجر.' });
    const dup = await query('SELECT id FROM coupons WHERE store_id = $1 AND code = $2 AND id <> $3', [store.id, c.code, id]);
    if (dup.rows.length) return res.status(409).json({ error: 'هذا الكود مستخدم مسبقاً.' });
    const r = await query(
      `UPDATE coupons SET code=$1, type=$2, value=$3, min_total=$4, max_uses=$5, expires_at=$6, active=$7,
              scope=$8, scope_ids=$9::jsonb, max_discount=$10, starts_at=$11, per_customer=$12,
              first_order_only=$13, min_items=$14, exclude_sale=$15
       WHERE id=$16 AND store_id=$17 RETURNING *`,
      [...couponArgs(c), id, store.id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'الكوبون غير موجود.' });
    res.json({ coupon: mapCoupon(r.rows[0]) });
  } catch (err) { next(err); }
}

export async function deleteCoupon(req, res, next) {
  const { id } = req.params;
  try {
    const store = await getUserStore(req.user.id);
    if (!store) return res.status(404).json({ error: 'لا يوجد متجر.' });
    const r = await query('DELETE FROM coupons WHERE id = $1 AND store_id = $2 RETURNING id', [id, store.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'الكوبون غير موجود.' });
    res.json({ ok: true, id });
  } catch (err) { next(err); }
}

// ── تحقّق عام من الكوبون (الزبون عند السلة) ─────────────────────
export async function validateCoupon(req, res, next) {
  const slug = String(req.body.slug || '').trim();
  const code = String(req.body.code || '').trim().toUpperCase();
  const subtotalIn = Math.max(0, Number(req.body.subtotal) || 0);
  if (!slug || !code) return res.status(400).json({ error: 'بيانات ناقصة.' });
  try {
    const s = await query('SELECT id FROM stores WHERE slug = $1', [slug]);
    if (!s.rows.length) return res.status(404).json({ valid: false, error: 'متجر غير موجود.' });
    const storeId = s.rows[0].id;
    const r = await query('SELECT * FROM coupons WHERE store_id = $1 AND code = $2', [storeId, code]);
    const coupon = r.rows[0];
    if (!coupon) return res.json({ valid: false, reason: 'invalid' });

    // القطعُ من القاعدةِ لا من الواجهة: السعرُ والفئةُ والعرضُ كما يحسبُها الطلبُ نفسُه
    const items = Array.isArray(req.body.items) ? req.body.items.slice(0, 40) : null;
    let ctx = subtotalIn;
    if (items && items.length) {
      const lines = await cartLines(storeId, items);
      ctx = { subtotal: lines.reduce((t, l) => t + l.price * l.qty, 0), lines };
    }
    const ev = evaluateCoupon(await withLiveUsage(storeId, coupon), ctx);
    if (!ev.ok) return res.json({ valid: false, reason: ev.reason, minTotal: ev.minTotal, minItems: ev.minItems, startsAt: ev.startsAt });
    const cc = await couponCustomerCheck(storeId, coupon, req.body.phone);
    if (!cc.ok) return res.json({ valid: false, reason: cc.reason });
    res.json({
      valid: true, code: coupon.code, type: coupon.type, value: Number(coupon.value),
      discount: ev.discount, freeShipping: ev.freeShipping,
    });
  } catch (err) { next(err); }
}

// سطورُ السلّةِ من القاعدة — لحسابِ الكوبون على القطعِ المشمولةِ فقط
export async function cartLines(storeId, items) {
  const ids = [...new Set(items.map((i) => String(i?.id || '')).filter((x) => /^[0-9a-f-]{36}$/i.test(x)))];
  if (!ids.length) return [];
  const r = await query(
    'SELECT id, price, old_price, sale_ends_at, category FROM products WHERE id = ANY($1::uuid[]) AND store_id = $2 AND hidden_at IS NULL',
    [ids, storeId]
  );
  const byId = new Map(r.rows.map((p) => [String(p.id), p]));
  return items.map((i) => {
    const p = byId.get(String(i?.id || ''));
    if (!p) return null;
    const st = saleState(p);
    return { id: String(p.id), category: normalizeCategory(p.category), price: st.price, onSale: st.onSale, qty: Math.max(1, Math.min(50, parseInt(i.qty, 10) || 1)) };
  }).filter(Boolean);
}
