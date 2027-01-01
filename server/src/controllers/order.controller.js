import { PHONE9 } from '../utils/phone9.js';
import crypto from 'crypto';
import { query, withTransaction } from '../config/db.js';
import { isLahzaConfigured, initializeTransaction, verifyTransaction, PAY_CURRENCY } from '../config/lahza.js';
import {
  createPlatformPayment, queryPlatformTransaction, isPlatformPaytabsConfigured,
  callbackSignatureOk, confirmPlatformPayment,
  buildSplitPayout, isPaymentSuccess,
} from '../config/paytabs.js';
import { evaluateCoupon, withLiveUsage, couponStillWithinLimit, couponCustomerCheck, COUPON_MAXED_MSG, COUPON_REASON_MSG } from './coupon.controller.js';
import { saleState } from '../utils/price.js';
import { normalizeCategory } from '../utils/category.js';
import { clearAbandoned } from './abandoned.controller.js';
import { sendMail, isMailConfigured } from '../utils/mail.js';
import { newOrderEmail, escHtml } from '../utils/emailTemplates.js';
import { notifyUser } from '../utils/notify.js';
// تأكيدُ الطلبِ يخصمُ المخزون، وكتالوجُ البائعةِ الآليّةِ مكشوفٌ دقيقتين —
// فنمسحُه هنا كي لا تعرضَ نمرةً باعتْها التاجرةُ للتوّ.
import { clearCatalog } from '../utils/salesAgent.js';
import { feeForCity, cityOfVillage } from '../config/deliveryCities.js';
import { variantInStock } from './stockRequest.controller.js';
import { normalizeMobile, isValidMobile } from '../utils/phone.js';
import { paidOnline, codAmount } from '../utils/cod.js';
import { phoneKey, validWa, loadWaBook, saveWa } from '../utils/waBook.js';

// إشعار صاحب المتجر (بريد + إشعار دفع على الجوال) عند وصول طلب جديد — بالخلفية
async function notifyOwnerNewOrder(storeId, info) {
  try {
    const r = await query(
      'SELECT u.id AS user_id, u.email, s.name AS store_name FROM stores s JOIN users u ON u.id = s.user_id WHERE s.id = $1',
      [storeId]
    );
    const row = r.rows[0];
    if (!row) return;

    // إشعار دفع على الجوال — للويب/PWA (VAPID) وللتطبيق الأصلي (APNs) معاً
    const pushPayload = {
      title: `🛍️ طلب جديد — ${row.store_name}`,
      body: `${info.name} · ₪${Number(info.total).toFixed(2)}`,
      url: '/dashboard?tab=myOrders',
      type: 'order',
    };
    notifyUser(row.user_id, pushPayload);

    if (!isMailConfigured() || !row.email) return;
    const rows = (info.items || [])
      .map((i) => `<li>${escHtml(i.name)}${i.color ? ` - ${escHtml(i.color)}` : ''}${i.size ? ` (${escHtml(i.size)})` : ''} ×${escHtml(i.qty)} — ₪${(Number(i.price) * Number(i.qty)).toFixed(2)}</li>`)
      .join('');
    await sendMail({
      to: row.email,
      ...newOrderEmail({
        storeName: row.store_name,
        customerName: info.name,
        customerPhone: info.phone,
        city: info.city,
        rowsHtml: rows,
        total: Number(info.total).toFixed(2),
      }),
    });
  } catch (err) {
    console.error('notifyOwnerNewOrder:', err.message);
  }
}

// يخصم الكمية المطلوبة من مخزون المنتج العام ومن مخزون المقاس/اللون (إن وُجد) — لا يقل عن صفر.
// تحديثٌ واحدٌ لكلِّ قطعة (عدّادُ المبيعات + المخزونُ العامّ + المقاس + اللون معاً) بدلَ أربعة:
// كان تأكيدُ طلبٍ بثلاثِ قطعٍ يرسلُ اثني عشرَ استعلاماً متتالياً داخلَ المعاملة.
// sign = -1 للخصم (تأكيد) و +1 للإرجاع (إلغاء طلبٍ خُصم).
const STOCK_SQL = `
  UPDATE products SET
    sold_count = GREATEST(0, sold_count - ($5::int * $2::int)),
    stock = CASE WHEN stock IS NULL THEN NULL ELSE GREATEST(0, stock + ($5::int * $2::int)) END,
    size_stock = CASE WHEN $3::text <> '' AND size_stock ? $3::text
      THEN jsonb_set(size_stock, ARRAY[$3::text], to_jsonb(GREATEST(0, COALESCE((size_stock->>$3::text)::int, 0) + ($5::int * $2::int))))
      ELSE size_stock END,
    color_stock = CASE WHEN $3::text <> '' AND $4::text <> '' AND color_stock ? $4::text AND (color_stock->$4::text) ? $3::text
      THEN jsonb_set(color_stock, ARRAY[$4::text, $3::text], to_jsonb(GREATEST(0, COALESCE((color_stock->$4::text->>$3::text)::int, 0) + ($5::int * $2::int))))
      ELSE color_stock END
  WHERE id = $1`;
const stockArgs = (it, sign) => [it.id, Number(it.qty) || 0, String(it.size || ''), String(it.color || ''), sign];

async function decrementStock(orderItems, q = query) {
  for (const it of orderItems) await q(STOCK_SQL, stockArgs(it, -1));
}

// يعيد الكميات للمخزون (عند إلغاء طلب سبق أن خُصم)
async function restoreStock(orderItems, q = query) {
  for (const it of orderItems || []) await q(STOCK_SQL, stockArgs(it, 1));
}

// ── حدودُ الطلب والمخزون ────────────────────────────────────────────────────
// الكمّيةُ السالبةُ أو الصفرُ كانت تصيرُ ١ (صحيح)، لكن لا سقفَ أعلى: طلبٌ بمئةِ ألفِ قطعةٍ
// كان يُقبَلُ فيُفسدُ الإحصاءاتِ ولوحةَ التاجرة. ولا يُسأَلُ المخزونُ لحظةَ الطلب.
const MAX_QTY = 50;     // لكلِّ سطر
const MAX_LINES = 40;   // أسطرُ الطلبِ الواحد

/** سطورُ الطلبِ كما يراها الكوبون: الفئةُ والسعرُ الحيُّ وهل عليها عرض */
function couponLines(orderItems, rows) {
  return orderItems.map((it) => {
    const p = rows.find((x) => x.id === it.id);
    return { id: String(it.id), category: normalizeCategory(p?.category), price: it.price, qty: it.qty, onSale: p ? saleState(p).onSale : false };
  });
}

/** يرفضُ سلّةً فوقَ الحدود قبلَ أيِّ استعلام — يعيدُ رسالةَ الخطأ أو '' */
function cartLimitError(items) {
  if (items.length > MAX_LINES) return `الطلب فيه قطع كتير — الحدّ ${MAX_LINES} صنف بالطلب الواحد.`;
  for (const i of items) {
    const q = parseInt(i?.qty, 10);
    if (Number.isFinite(q) && q > MAX_QTY) return `أقصى كمية للقطعة الواحدة ${MAX_QTY}.`;
  }
  return '';
}

// المتوفّرُ لقطعةٍ بلونِها ونمرتِها — الأدقُّ أوّلاً (لون×نمرة ← نمرة ← عامّ)، ولا حدَّ إن لم يُحدَّد مخزون
function availableFor(p, size, color) {
  const cs = p.color_stock && typeof p.color_stock === 'object' ? p.color_stock : {};
  const ss = p.size_stock && typeof p.size_stock === 'object' ? p.size_stock : {};
  if (size && color && cs[color] && typeof cs[color] === 'object' && cs[color][size] != null) return Number(cs[color][size]) || 0;
  if (size && ss[size] != null) return Number(ss[size]) || 0;
  if (p.stock != null) return Number(p.stock) || 0;
  return Infinity;
}

/** أوّلُ قطعةٍ طُلِبَ منها فوقَ المتوفّر — رسالةٌ بالاسمِ والعدد، أو '' */
function stockError(orderItems, rows) {
  const want = new Map();
  for (const it of orderItems) {
    const k = `${it.id}|${it.size}|${it.color}`;
    want.set(k, { it, qty: (want.get(k)?.qty || 0) + it.qty });
  }
  for (const { it, qty } of want.values()) {
    const p = rows.find((x) => x.id === it.id);
    if (!p) continue;
    const left = availableFor(p, String(it.size || ''), String(it.color || ''));
    if (qty > left) {
      return left > 0 ? `من «${it.name}» متوفّر ${left} بس.` : `«${it.name}» خلصت كمّيتها.`;
    }
  }
  return '';
}

// ── حساب الربح ────────────────────────────────────────────────────────────────
// الطلبات الجديدة تحمل لقطة تكلفة داخل كل عنصر (مجمّدة لحظة البيع) فربحها دقيق.
// الطلبات القديمة أُنشئت قبل وجود حقل التكلفة، فنقدّرها بتكلفة المنتج الحالية
// ونضع علم exact=false كي تُعرَض «تقديري» ولا يُبنى عليها قرار مالي كأنها مؤكّدة.
// المنتج بلا تكلفة محدّدة أصلاً → لا ربح له (نعدّه غير مكتمل لا ربحاً كاملاً).
export function orderProfit(order, costByProduct = new Map()) {
  const items = Array.isArray(order.items) ? order.items : [];
  let cogs = 0;          // تكلفة البضاعة المباعة
  let exact = true;      // كل العناصر من لقطة وقت البيع؟
  let known = 0;         // عناصر لها تكلفة معروفة
  for (const it of items) {
    const qty = Number(it.qty) || 0;
    let unit = it.cost != null ? Number(it.cost) : null;
    if (unit == null) {
      const fallback = costByProduct.get(String(it.id));
      if (fallback != null) { unit = Number(fallback); exact = false; }
    }
    if (unit != null && Number.isFinite(unit)) { cogs += unit * qty; known += 1; }
  }
  const complete = items.length > 0 && known === items.length;
  if (!complete) return { cogs: null, profit: null, exact: false, complete: false };
  // الربح = ما دفعه الزبون − تكلفة البضاعة − أجرة التوصيل. الخصم مطروح أصلاً من الإجمالي.
  const profit = Number(order.total || 0) - cogs - Number(order.deliveryFee ?? order.delivery_fee ?? 0);
  return { cogs: Math.round(cogs * 100) / 100, profit: Math.round(profit * 100) / 100, exact, complete: true };
}

// خريطة تكلفة منتجات المتجر — للطلبات القديمة التي بلا لقطة
export async function storeCostMap(storeId) {
  try {
    const r = await query('SELECT id, cost FROM products WHERE store_id = $1 AND cost IS NOT NULL', [storeId]);
    return new Map(r.rows.map((p) => [String(p.id), Number(p.cost)]));
  } catch (err) {
    // 42703 = عمود غير موجود. قائمة الطلبات شريان المتجر ولا يجوز أن تسقط لأجل
    // رقم محاسبي: نُرجع خريطة فارغة فيظهر الربح «غير محسوب» بدل خطأ خادم يُخفي
    // الطلبات كلها. حدث هذا فعلاً حين سبق الكودُ ترقيةَ قاعدة البيانات.
    if (err.code === '42703') return new Map();
    throw err;
  }
}

const SITE = () => (process.env.PUBLIC_SITE_URL || process.env.CLIENT_URL || 'http://localhost:5173').replace(/\/$/, '');

async function getUserStore(userId) {
  const r = await query('SELECT id FROM stores WHERE user_id = $1', [userId]);
  return r.rows[0] || null;
}

// إنشاء طلب دفع بالبطاقة عبر Paytabs (بيانات المتجر الخاصة)
export async function checkout(req, res, next) {
  const { items, customer } = req.body;
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'السلة فارغة.' });
  }
  const limitErr = cartLimitError(items);
  if (limitErr) return res.status(400).json({ error: limitErr });
  const name = (customer?.name || '').trim();
  const phone = normalizeMobile(customer?.phone);
  if (!name || !phone) return res.status(400).json({ error: 'الاسم ورقم الهاتف مطلوبان.' });
  if (!isValidMobile(phone)) {
    return res.status(400).json({ error: 'رقم الهاتف لازم يبدأ بـ 05 ويتكوّن من ١٠ أرقام.' });
  }

  try {
    const ids = items.map((i) => i.id);
    const r = await query(
      'SELECT id, name, price, old_price, sale_ends_at, category, cost, store_id, stock, size_stock, color_stock FROM products WHERE id = ANY($1::uuid[]) AND hidden_at IS NULL',
      [ids]
    );
    if (r.rows.length === 0) return res.status(400).json({ error: 'منتجات غير صالحة.' });

    const storeId = r.rows[0].store_id;
    if (!r.rows.every((p) => p.store_id === storeId)) {
      return res.status(400).json({ error: 'الدفع بالبطاقة يدعم منتجات متجر واحد لكل طلب.' });
    }

    // الدفعُ يمرُّ بحسابِ المنصّة، ويُساقُ نصيبُ المتجرِ إلى مصرفِه — فالتاجرةُ لا
    // تفتحُ حساباً ولا تنسخُ مفتاحاً. طريقان لنفسِ الغاية: حسابٌ فرعيٌّ عند Lahza
    // (الفلسطينيّة) أو مستفيدٌ عند PayTabs. نُقدّمُ Lahza إن كانت مهيّأة.
    const storeRow = await query(
      `SELECT card_payment_enabled, lahza_subaccount, paytabs_entity_id, payout_status,
              platform_fee_percent, name, name AS store_name, delivery_tiers, free_shipping_over
         FROM stores WHERE id = $1`,
      [storeId]
    );
    const store = storeRow.rows[0];
    // المفتاحُ يُحرَسُ هنا لا بالواجهةِ وحدَها: إخفاءُ الزرِّ لا يمنعُ طلباً
    // مُلفَّقاً، فالتاجرةُ التي أطفأت الدفعَ بالبطاقةِ لا يُقبَضُ لها بالبطاقة.
    const ownerEnabled = Boolean(store?.card_payment_enabled);
    const useLahza = Boolean(ownerEnabled && store?.lahza_subaccount && isLahzaConfigured());
    const usePaytabs = Boolean(ownerEnabled && store?.paytabs_entity_id && isPlatformPaytabsConfigured());
    if (!useLahza && !usePaytabs) {
      return res.status(503).json({ error: 'الدفع بالبطاقة غير مُفعّل في هذا المتجر.' });
    }

    let subtotal = 0;
    const orderItems = items.map((i) => {
      const p = r.rows.find((x) => x.id === i.id);
      if (!p) return null;
      const qty = Math.max(1, parseInt(i.qty, 10) || 1);
      const { price } = saleState(p); // عرضٌ انتهى وقتُه يعودُ بسعرِه الأصليّ كما تراه الزبونة
      subtotal += price * qty;
      return { id: p.id, name: p.name, price, qty, size: i.size || '', color: i.color || '', cost: p.cost != null ? Number(p.cost) : null };
    }).filter(Boolean);
    if (orderItems.length === 0 || subtotal <= 0) return res.status(400).json({ error: 'طلب غير صالح.' });
    const outOfStock = stockError(orderItems, r.rows);
    if (outOfStock) return res.status(409).json({ error: outOfStock });

    // رسوم التوصيل + كوبون/خصم (نفس منطق COD)
    let cityName = String(customer?.city || '').trim();
    let areaName = String(customer?.area || '').trim();
    const parent = cityOfVillage(cityName);
    if (parent) { if (!areaName) areaName = cityName; cityName = parent; }
    let deliveryFee = feeForCity(cityName, store.delivery_tiers);

    const couponCode = String(req.body?.coupon?.code || '').trim().toUpperCase();
    let discount = 0;
    let appliedCoupon = '';
    let freeShipCoupon = false; // كوبونُ «توصيل مجّاني»
    if (couponCode) {
      const cr = await query('SELECT * FROM coupons WHERE store_id = $1 AND code = $2', [storeId, couponCode]);
      const ev = evaluateCoupon(await withLiveUsage(storeId, cr.rows[0]), { subtotal, lines: couponLines(orderItems, r.rows) });
      // كوبونٌ لا يصلحُ لهذه السلّة أو لهذه الزبونة: نقولُ السببَ بدل أن يمرَّ الطلبُ بسعرٍ كاملٍ بصمت
      if (!ev.ok) return res.status(409).json({ error: COUPON_REASON_MSG[ev.reason] || COUPON_REASON_MSG.invalid });
      const cc = await couponCustomerCheck(storeId, cr.rows[0], phone);
      if (!cc.ok) return res.status(409).json({ error: COUPON_REASON_MSG[cc.reason] });
      discount = ev.discount; appliedCoupon = cr.rows[0].code; freeShipCoupon = ev.freeShipping;
    }

    const freeOver = Math.max(0, Number(store.free_shipping_over) || 0);
    if (freeOver > 0 && Math.max(0, subtotal - discount) >= freeOver) deliveryFee = 0;
    if (freeShipCoupon) deliveryFee = 0;
    const total = Math.max(0, subtotal - discount) + deliveryFee;

    // البطاقةُ تحملُ ثمنَ البضاعةِ وحدَه — ورسومُ التوصيلِ تُدفَعُ نقداً للمندوب.
    // الطلبُ يُخزَّنُ بقيمتِه الكاملةِ (total) كما هو، والمخصومُ من البطاقةِ هذا.
    const charge = Math.max(0, subtotal - discount);
    // خصمٌ يبتلعُ ثمنَ البضاعةِ كلَّه: لا شيءَ تأخذُه البوّابة، وتردُّ خطأً غامضاً
    // لو أُرسِلَ لها صفر. الاستلامُ هو طريقُ هذا الطلب.
    if (charge <= 0) {
      return res.status(400).json({ error: 'قيمة المنتجات صفر بعد الخصم — أكملي الطلب بالدفع عند الاستلام.' });
    }

    const reference = 'BZ-' + crypto.randomBytes(5).toString('hex').toUpperCase();
    const orderRes = await query(
      `INSERT INTO orders (store_id, customer_name, customer_email, customer_phone, items, total, currency, status, reference, city, area, address, notes, delivery_fee, coupon_code, discount, payment_method)
       VALUES ($1, $2, $3, $4, $5, $6, 'ILS', 'pending', $7, $8, $9, $10, $11, $12, $13, $14, 'card') RETURNING id`,
      [storeId, name, customer.email || '', phone, JSON.stringify(orderItems), total, reference,
        cityName, areaName, (customer?.address || '').trim(), (customer?.notes || '').trim().slice(0, 500), deliveryFee,
        appliedCoupon, discount]
    );
    if (appliedCoupon && !(await couponStillWithinLimit(storeId, appliedCoupon, phone))) {
      await query('DELETE FROM orders WHERE id = $1', [orderRes.rows[0].id]);
      return res.status(409).json({ error: COUPON_MAXED_MSG });
    }

    // عمولةُ المنصّةِ على الطلب — صفرٌ افتراضاً، فدخلُنا من الاشتراكِ لا منها.
    // تُحسَبُ على المخصومِ فعلاً لا على قيمةِ الطلب: لا يُقتطَعُ نصيبٌ من مالٍ
    // لم يمرَّ بالبوّابةِ أصلاً (رسومُ التوصيلِ تُقبَضُ نقداً عند الباب).
    const feePercent = Math.min(100, Math.max(0, Number(store.platform_fee_percent) || 0));
    const platformCut = Math.round(charge * feePercent) / 100;

    let payUrl = '';
    let tranRef = '';
    try {
      if (useLahza) {
        const r = await initializeTransaction({
          email: customer.email || 'customer@bazara.shop',
          amount: charge,
          currency: PAY_CURRENCY,
          reference,
          callbackUrl: `${SITE()}/payment/callback`,
          subaccount: store.lahza_subaccount,
          transactionCharge: platformCut,
          // رسومُ البوّابةِ على المنصّةِ لا على التاجرة: تقبضُ نصيبَها كاملاً كما اتّفقنا
          bearer: 'account',
          metadata: { store: store.store_name, orderRef: reference },
        });
        payUrl = r?.data?.authorization_url || '';
        tranRef = r?.data?.reference || reference;
      } else {
        const r = await createPlatformPayment({
          splitPayout: buildSplitPayout(store, charge),
          cartId: reference,
          currency: 'ILS',
          amount: charge,
          description: `طلب ${reference} — ${store.store_name}`,
          customerName: name,
          customerEmail: customer.email || 'customer@bazara.shop',
          customerPhone: phone,
          customerCity: cityName || 'Ramallah',
          customerAddress: (customer?.address || '').trim() || 'N/A',
          callbackUrl: `${SITE()}/api/orders/paytabs-callback`,
          returnUrl: `${SITE()}/payment/callback`,
        });
        payUrl = r?.redirect_url || '';
        tranRef = r?.tran_ref || '';
      }
    } catch (payErr) {
      console.error(`فشل إنشاء صفحة دفع للمتجر ${storeId}:`, payErr.message);
    }

    // صفحةُ الدفع لم تُولد: نحذف الطلبَ المعلّق كي لا يبقى شبحاً بلوحة التاجرة
    if (!payUrl) {
      await query('DELETE FROM orders WHERE id = $1', [orderRes.rows[0].id]);
      return res.status(502).json({ error: 'تعذّر إنشاء صفحة الدفع. جرّبي الدفع عند الاستلام أو حاولي لاحقاً.' });
    }

    await query('UPDATE orders SET tran_ref = $1 WHERE id = $2', [tranRef, orderRes.rows[0].id]);

    res.json({ redirectUrl: payUrl, reference });
  } catch (err) {
    next(err);
  }
}

// إنشاء طلب الدفع عند الاستلام (واتساب) — يُحفظ بالنظام بحالة "جديد" (بلا دفع إلكتروني)
export async function createCodOrder(req, res, next) {
  const { items, customer } = req.body;
  // مفتاحُ منع التكرار: يرسله المتصفّح مع الطلب ويعيده مع كلّ محاولةٍ من
  // الطابور. فإن كان الانقطاعُ بالردّ لا بالطلب — أي سُجّل الطلبُ ولم يصل
  // التأكيد — لم تُنشَأ نسخةٌ ثانية عند الإعادة: نردّ بالطلب الأوّل نفسه.
  const idemKey = String(req.body?.idempotencyKey || '').trim().slice(0, 64) || null;
  if (idemKey) {
    const seen = await query('SELECT reference FROM orders WHERE idempotency_key = $1', [idemKey]);
    if (seen.rows[0]) {
      return res.status(200).json({ reference: seen.rows[0].reference, duplicate: true });
    }
  }
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'السلة فارغة.' });
  }
  const limitErr = cartLimitError(items);
  if (limitErr) return res.status(400).json({ error: limitErr });
  const name = (customer?.name || '').trim();
  // رقم الموبايل: نوحّده لصيغة محليّة (05XXXXXXXX) ونرفض أي شكل ثاني — أوبتيموس لا
  // يقبل رقماً أطول أو أقصر من ١٠ خانات ولا المقدّمات الدوليّة (00970 / +972 …)
  const phone = normalizeMobile(customer?.phone);
  if (!name || !phone) return res.status(400).json({ error: 'الاسم ورقم الهاتف مطلوبان.' });
  if (!isValidMobile(phone)) {
    return res.status(400).json({ error: 'رقم الهاتف لازم يبدأ بـ 05 ويتكوّن من ١٠ أرقام (مثال: 0599123456).' });
  }

  try {
    // نحسب الإجمالي من قاعدة البيانات (لا نثق بأسعار العميل) ونتأكد أن المنتجات من متجر واحد
    const ids = items.map((i) => i.id);
    // المخفيّةُ عن الزبائن لا تُطلَب ولو بقيت بسلّةٍ قديمة — تسقطُ كالمحذوفة
    const r = await query('SELECT id, name, price, old_price, sale_ends_at, category, cost, store_id, stock, size_stock, color_stock FROM products WHERE id = ANY($1::uuid[]) AND hidden_at IS NULL', [ids]);
    if (r.rows.length === 0) return res.status(400).json({ error: 'منتجات غير صالحة.' });

    const storeId = r.rows[0].store_id;
    if (!r.rows.every((p) => p.store_id === storeId)) {
      return res.status(400).json({ error: 'الطلب يجب أن يكون من متجر واحد.' });
    }

    let subtotal = 0;
    const orderItems = items
      .map((i) => {
        const p = r.rows.find((x) => x.id === i.id);
        if (!p) return null;
        const qty = Math.max(1, parseInt(i.qty, 10) || 1);
        const { price } = saleState(p); // عرضٌ انتهى وقتُه يعودُ بسعرِه الأصليّ كما تراه الزبونة
        subtotal += price * qty;
        return { id: p.id, name: p.name, price, qty, size: i.size || '', color: i.color || '', cost: p.cost != null ? Number(p.cost) : null };
      })
      .filter(Boolean);
    if (orderItems.length === 0 || subtotal <= 0) return res.status(400).json({ error: 'طلب غير صالح.' });
    const outOfStock = stockError(orderItems, r.rows);
    if (outOfStock) return res.status(409).json({ error: outOfStock });

    // رسوم التوصيل تُحسب على الخادم من مدينة الزبون وشرائح المتجر الثلاث (لا نثق برقم
    // الواجهة). الشحن المجاني يُطبَّق بعد الخصم.
    const dcfg = await query('SELECT delivery_tiers, free_shipping_over FROM stores WHERE id = $1', [storeId]);
    const dsettings = dcfg.rows[0] || {};
    // المدينة والقرية: نسخة قديمة من التطبيق (كاش الـPWA) قد ترسل اسم قرية بحقل
    // المدينة — نُرجّعها لمدينتها ونضع القرية بحقلها، فتظل الأجرة والإرسال للتوصيل صح.
    let cityName = String(customer?.city || '').trim();
    let areaName = String(customer?.area || '').trim();
    const parent = cityOfVillage(cityName);
    if (parent) { if (!areaName) areaName = cityName; cityName = parent; }
    let deliveryFee = feeForCity(cityName, dsettings.delivery_tiers);

    // كوبون الخصم (إن وُجد): نتحقّق منه من قاعدة البيانات ونحسب الخصم على المجموع الفرعي
    const couponCode = String(req.body?.coupon?.code || customer?.couponCode || '').trim().toUpperCase();
    let discount = 0;
    let appliedCoupon = '';
    let freeShipCoupon = false; // كوبونُ «توصيل مجّاني»
    if (couponCode) {
      const cr = await query('SELECT * FROM coupons WHERE store_id = $1 AND code = $2', [storeId, couponCode]);
      const ev = evaluateCoupon(await withLiveUsage(storeId, cr.rows[0]), { subtotal, lines: couponLines(orderItems, r.rows) });
      // كوبونٌ لا يصلحُ لهذه السلّة أو لهذه الزبونة: نقولُ السببَ بدل أن يمرَّ الطلبُ بسعرٍ كاملٍ بصمت
      if (!ev.ok) return res.status(409).json({ error: COUPON_REASON_MSG[ev.reason] || COUPON_REASON_MSG.invalid });
      const cc = await couponCustomerCheck(storeId, cr.rows[0], phone);
      if (!cc.ok) return res.status(409).json({ error: COUPON_REASON_MSG[cc.reason] });
      discount = ev.discount; appliedCoupon = cr.rows[0].code; freeShipCoupon = ev.freeShipping;
    }

    // عرض الفلاش (خصم متجر مؤقّت على كل شي) — أولوية بعد الكوبون، لا يُجمع مع غيره.
    // نعتمد النسبة ووقت الانتهاء من الخادم (لا نثق بالواجهة). نخزّنه كعلامة FLASH
    // في coupon_code ليظهر لصاحب المتجر ويمنع الإحالة/الولاء من الجمع.
    if (!appliedCoupon) {
      const fr = await query('SELECT flash_percent, flash_ends_at FROM stores WHERE id = $1', [storeId]);
      const fp = Number(fr.rows[0]?.flash_percent || 0);
      const fe = fr.rows[0]?.flash_ends_at ? new Date(fr.rows[0].flash_ends_at).getTime() : 0;
      if (fp > 0 && fe > Date.now()) {
        discount = Math.min(subtotal, Math.round((subtotal * fp) / 100 * 100) / 100);
        appliedCoupon = 'FLASH';
      }
    }

    // خصم الإحالة (فقط إن لم يُطبَّق كوبون/فلاش — لا نجمع خصمين): يُحسب على الخادم من نسبة المتجر
    let referralCode = '';
    if (!appliedCoupon) {
      const refIn = String(req.body?.referralCode || '').trim().toUpperCase().slice(0, 20);
      if (refIn) {
        const sr = await query('SELECT referral_percent FROM stores WHERE id = $1', [storeId]);
        const percent = Number(sr.rows[0]?.referral_percent || 0);
        if (percent > 0) {
          const rf = await query('SELECT code FROM referrals WHERE store_id = $1 AND code = $2', [storeId, refIn]);
          if (rf.rows.length) {
            discount = Math.min(subtotal, Math.round((subtotal * percent) / 100 * 100) / 100);
            referralCode = rf.rows[0].code;
          }
        }
      }
    }

    // خصم الولاء (أدنى أولوية — لا يُجمع مع كوبون/إحالة): كل N طلبات مؤكّدة
    // لنفس الرقم بهذا المتجر → خصم % على هذا الطلب. الخادم هو الحكم (لا نثق بالواجهة).
    if (!appliedCoupon && !referralCode) {
      const ls = await query('SELECT loyalty_every, loyalty_percent FROM stores WHERE id = $1', [storeId]);
      const every = Number(ls.rows[0]?.loyalty_every || 0);
      const percent = Number(ls.rows[0]?.loyalty_percent || 0);
      const last9 = phone.replace(/\D/g, '').slice(-9);
      if (every >= 2 && percent > 0 && last9.length === 9) {
        // نحسب المؤكّدة (تحدّد استحقاق الدورة)، وكذلك أي طلب "جديد" غير مؤكّد لنفس
        // الرقم أخذ خصم ولاء فعلاً (discount>0 بلا كوبون/إحالة) — فلا يُمنح الخصم
        // مرتين لو أنشأ الزبون عدّة طلبات قبل تأكيد أيٍّ منها (كان ثغرة).
        const cr = await query(
          `SELECT
             COUNT(*) FILTER (WHERE status IN ('confirmed','shipped','delivered'))::int AS confirmed,
             COUNT(*) FILTER (WHERE status = 'new' AND discount > 0 AND coupon_code = '' AND COALESCE(referral_code,'') = '')::int AS pending_reward
           FROM orders
           WHERE store_id = $1 AND ${PHONE9('customer_phone')} = $2`,
          [storeId, last9]
        );
        const confirmed = cr.rows[0].confirmed;
        const pendingReward = cr.rows[0].pending_reward;
        if (confirmed > 0 && confirmed % every === 0 && pendingReward === 0) {
          discount = Math.min(subtotal, Math.round((subtotal * percent) / 100 * 100) / 100);
        }
      }
    }

    // شحن مجاني فوق مبلغ (بعد الخصم) إن فعّله المتجر
    const freeOver = Math.max(0, Number(dsettings.free_shipping_over) || 0);
    if (freeOver > 0 && Math.max(0, subtotal - discount) >= freeOver) deliveryFee = 0;
    if (freeShipCoupon) deliveryFee = 0;

    const total = Math.max(0, subtotal - discount) + deliveryFee;
    const reference = 'BZ-' + crypto.randomBytes(5).toString('hex').toUpperCase();

    const ins = await query(
      `INSERT INTO orders (store_id, customer_name, customer_email, customer_phone, items, total, currency, status, reference, city, area, address, notes, delivery_fee, coupon_code, discount, referral_code, idempotency_key)
       VALUES ($1, $2, '', $3, $4, $5, 'ILS', 'new', $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
      [storeId, name, phone, JSON.stringify(orderItems), total, reference,
        cityName, areaName, (customer?.address || '').trim(), (customer?.notes || '').trim().slice(0, 500), deliveryFee,
        appliedCoupon, discount, referralCode, idemKey]
    );
    // الكوبونُ المحدودُ يُعادُ فحصُه وهذا الطلبُ محسوبٌ معه (لا يمرُّ طلبانِ متزامنانِ فوقَ الحدّ)
    if (appliedCoupon && appliedCoupon !== 'FLASH' && !(await couponStillWithinLimit(storeId, appliedCoupon, phone))) {
      await query('DELETE FROM orders WHERE id = $1', [ins.rows[0].id]);
      return res.status(409).json({ error: COUPON_MAXED_MSG });
    }

    // ملاحظة: لا نخصم المخزون ولا نرفع عدّاد الكوبون عند الإنشاء —
    // يتمّ ذلك عند تأكيد صاحب المتجر للطلب، ويُعاد عند الإلغاء (تحكّم أدق).

    res.status(201).json({ orderId: ins.rows[0].id, reference, discount, total });

    // الطلب اكتمل فعلياً → نحذف مسودته من "الطلبات غير المكتملة" (بالخلفية)
    clearAbandoned(storeId, phone);

    // إشعار صاحب المتجر بالبريد (بالخلفية)
    notifyOwnerNewOrder(storeId, { name, phone, city: [cityName, areaName].filter(Boolean).join(' - '), items: orderItems, total })
      .catch((e) => console.error('notify:', e.message));
  } catch (err) {
    next(err);
  }
}

// إشعار المالك فوراً عندما يُصفّر تأكيدُ طلبٍ مخزونَ منتج بالكامل — حتى لا يبقى
// يعلن/يعرض منتجاً خالصاً. يُستدعى بالخلفية بعد خصم المخزون (لا يفشل الطلب أبداً).
async function notifySoldOut(storeId, items) {
  const ids = [...new Set((items || []).map((i) => i.id).filter(Boolean))];
  if (!ids.length) return;
  const r = await query('SELECT id, name, stock, size_stock, color_stock FROM products WHERE id = ANY($1::uuid[])', [ids]);
  const sumObj = (o) => Object.values(o || {}).reduce((a, b) => a + (Number(b) || 0), 0);
  const soldOut = r.rows.filter((p) => {
    if (p.stock !== null && p.stock !== undefined) return Number(p.stock) <= 0;
    const cs = p.color_stock && typeof p.color_stock === 'object' ? p.color_stock : {};
    const ss = p.size_stock && typeof p.size_stock === 'object' ? p.size_stock : {};
    if (Object.keys(cs).length) return Object.values(cs).reduce((s, z) => s + sumObj(z), 0) <= 0;
    if (Object.keys(ss).length) return sumObj(ss) <= 0;
    return false; // بلا مخزون محدّد = متوفر دائماً
  });
  if (!soldOut.length) return;
  const sr = await query('SELECT user_id, name FROM stores WHERE id = $1', [storeId]);
  const s = sr.rows[0];
  if (!s) return;
  for (const p of soldOut.slice(0, 3)) {
    const payload = {
      title: `⚠️ نفدت الكمية — ${s.name}`,
      body: `"${p.name}" خلص مخزونه بالكامل — أعد توفيره أو أوقف إعلانه`,
      url: '/dashboard?tab=products',
      type: 'stock',
    };
    notifyUser(s.user_id, payload);
  }
}

// تحديث حالة الطلب (صاحب المتجر فقط)
const ORDER_STATUSES = ['new', 'confirmed', 'shipped', 'delivered', 'cancelled'];
// الحالات التي تعني أن الطلب مؤكّد ويجب خصم مخزونه
const APPLY_STATUSES = ['confirmed', 'shipped', 'delivered'];
// يطبّق حالة على طلب (مع خصم/إعادة المخزون وعدّاد الكوبون/الإحالة ذرّياً).
// مُصدَّرة ليعيد استخدامها تكامل أوبتيموس (يحوّل الطلب لـ"تم الشحن" تلقائياً عند الإرسال).
export async function applyOrderStatus(storeId, id, status) {
  const cur = await query(
    'SELECT items, status, stock_applied, coupon_code, referral_code FROM orders WHERE id = $1 AND store_id = $2',
    [id, storeId]
  );
  const order = cur.rows[0];
  if (!order) return { ok: false, code: 404 };

  const shouldApply = APPLY_STATUSES.includes(status);
  // الطلب يُعتبر "مخصوماً" إن كان العلم مضبوطاً، أو كانت حالته الحالية مؤكّدة
  const wasApplied = order.stock_applied || APPLY_STATUSES.includes(order.status);
  let stockApplied = wasApplied;
  if (shouldApply && !wasApplied) stockApplied = true;
  else if (!shouldApply && wasApplied) stockApplied = false;

  // تغيير المخزون والكوبون/الإحالة وحالة الطلب داخل معاملة واحدة (ذرّية)
  await withTransaction(async (q) => {
    if (shouldApply && !wasApplied) {
      await decrementStock(order.items, q);
      if (order.coupon_code) {
        await q('UPDATE coupons SET used_count = used_count + 1 WHERE store_id = $1 AND code = $2', [storeId, order.coupon_code]);
      }
      if (order.referral_code) {
        await q('UPDATE referrals SET uses = uses + 1 WHERE store_id = $1 AND code = $2', [storeId, order.referral_code]);
      }
    } else if (!shouldApply && wasApplied) {
      await restoreStock(order.items, q);
      if (order.coupon_code) {
        await q('UPDATE coupons SET used_count = GREATEST(0, used_count - 1) WHERE store_id = $1 AND code = $2', [storeId, order.coupon_code]);
      }
      if (order.referral_code) {
        await q('UPDATE referrals SET uses = GREATEST(0, uses - 1) WHERE store_id = $1 AND code = $2', [storeId, order.referral_code]);
      }
    }
    // نُثبّتُ لحظةَ بلوغِ هذه المرحلةِ مع الحالةِ نفسِها بنفسِ المعاملة: لو كُتبت
    // الحالةُ وسقطَ الوقتُ لظهرَ بالتتبّعِ طلبٌ «تمّ شحنُه» بلا تاريخِ شحن.
    // jsonb_set بلا حذفِ ما سبق: الرجوعُ لحالةٍ سابقةٍ لا يمحو تاريخَها الأوّل.
    // الحالةُ تُمرَّرُ مرّتين ($1 للعمودِ و$5 لمفتاحِ الـJSON) عمداً: استعمالُ
    // المعاملِ نفسِه بالموضعَين يجعلُ بوستغرس يستنتجُ له نوعَين متضاربَين
    // (varchar للعمودِ وtext داخلَ ARRAY) فيرفضُ الجملةَ كلَّها.
    await q(
      `UPDATE orders
          SET status = $1, stock_applied = $2,
              status_at = jsonb_set(COALESCE(status_at, '{}'::jsonb), ARRAY[$5::text], to_jsonb(now()), true)
        WHERE id = $3 AND store_id = $4`,
      [status, stockApplied, id, storeId, status]
    );
  });
  // تغيّرَ المخزونُ (خصماً أو إرجاعاً): كتالوجُ البائعةِ الآليّةِ بايتٌ قديمٌ الآن
  if (shouldApply !== wasApplied) clearCatalog(storeId);
  // خُصم المخزون للتو؟ نفحص بالخلفية إن نفد منتج بالكامل ونُشعر المالك
  if (shouldApply && !wasApplied) notifySoldOut(storeId, order.items).catch(() => {});
  return { ok: true, status };
}

export async function updateOrderStatus(req, res, next) {
  const { id } = req.params;
  const status = (req.body.status || '').trim();
  if (!ORDER_STATUSES.includes(status)) return res.status(400).json({ error: 'حالة غير صالحة.' });
  try {
    const store = await getUserStore(req.user.id);
    if (!store) return res.status(404).json({ error: 'لا يوجد متجر.' });

    // الطلب المُسلَّم لشركة توصيل تُدار حالته من عندهم فقط: نرفض أي تعديل يدوي
    // هنا لا بالواجهة وحدها — وإلا بقي ممكناً عبر الـAPI مباشرةً، وتضاربت حالة
    // بازارا مع حالة الشحنة الحقيقية.
    const held = await query(
      `SELECT opost_id, eps_id, gobox_id FROM orders WHERE id = $1 AND store_id = $2`,
      [id, store.id]
    );
    if (!held.rows[0]) return res.status(404).json({ error: 'الطلب غير موجود.' });
    const h = held.rows[0];
    if (h.opost_id || h.eps_id || h.gobox_id) {
      return res.status(409).json({ error: 'هذا الطلب بعهدة شركة التوصيل — حالته تتحدّث تلقائياً من عندهم ولا تُعدَّل يدوياً.' });
    }

    const r = await applyOrderStatus(store.id, id, status);
    if (!r.ok) return res.status(r.code || 400).json({ error: 'الطلب غير موجود.' });
    res.json({ ok: true, status });
  } catch (err) {
    next(err);
  }
}

// عدد الطلبات الجديدة (غير المؤكّدة) — للشارة في التطبيق
export async function getNewOrdersCount(req, res, next) {
  try {
    const store = await getUserStore(req.user.id);
    if (!store) return res.json({ count: 0 });
    const r = await query("SELECT COUNT(*)::int AS c FROM orders WHERE store_id = $1 AND status = 'new'", [store.id]);
    res.json({ count: r.rows[0].c });
  } catch (err) {
    next(err);
  }
}

// إحصائيات متجر المشترك (مبيعات/طلبات/أكثر المنتجات/نشاط آخر 7 أيام)
export async function getStats(req, res, next) {
  try {
    const store = await getUserStore(req.user.id);
    if (!store) return res.status(404).json({ error: 'لا يوجد متجر.' });
    const sid = store.id;
    const PAID = "status IN ('confirmed','shipped','delivered')"; // الطلبات المؤكّدة = مبيعات فعلية

    const totals = await query(
      `SELECT
         COUNT(*)::int AS total_orders,
         COUNT(*) FILTER (WHERE status='new')::int AS new_orders,
         COUNT(*) FILTER (WHERE ${PAID})::int AS confirmed_orders,
         COUNT(*) FILTER (WHERE status='delivered')::int AS delivered_orders,
         COUNT(*) FILTER (WHERE status='cancelled')::int AS cancelled_orders,
         COALESCE(SUM(total) FILTER (WHERE ${PAID}), 0) AS revenue
       FROM orders WHERE store_id = $1`,
      [sid]
    );

    // السلات المتروكة الحاليّة (فرصة بيع ضائعة) — عدد + قيمتها الإجمالية
    const aband = await query(
      `SELECT COUNT(*)::int AS cnt, COALESCE(SUM(total), 0) AS val
       FROM abandoned_checkouts WHERE store_id = $1 AND updated_at < now() - interval '10 minutes'`,
      [sid]
    );

    // طلبات التوفّر المعلّقة (لم تُحوّل) — كم منها رجع متوفّراً وجاهز لتنبيه الزبونة
    const stockReq = await query(
      `SELECT sr.color, sr.size, p.stock, p.size_stock, p.color_stock
       FROM stock_requests sr LEFT JOIN products p ON p.id = sr.product_id
       WHERE sr.store_id = $1 AND sr.order_id IS NULL`,
      [sid]
    );
    const stockRequestsPending = stockReq.rows.length;
    const stockRequestsReady = stockReq.rows.filter((x) => variantInStock(x, x.color, x.size)).length;

    const top = await query(
      `SELECT it->>'name' AS name, SUM((it->>'qty')::int)::int AS qty
       FROM orders o, jsonb_array_elements(o.items) it
       WHERE o.store_id = $1 AND o.${PAID}
       GROUP BY it->>'name' ORDER BY qty DESC LIMIT 5`,
      [sid]
    );

    const daily = await query(
      `SELECT to_char(d, 'YYYY-MM-DD') AS day, COALESCE(c.orders, 0)::int AS orders,
              COALESCE(c.revenue, 0) AS revenue
       FROM generate_series((now() - interval '6 days')::date, now()::date, '1 day') d
       LEFT JOIN (
         SELECT created_at::date AS day, COUNT(*) AS orders,
                SUM(total) FILTER (WHERE ${PAID}) AS revenue
         FROM orders WHERE store_id = $1 AND created_at >= (now() - interval '6 days')::date
         GROUP BY created_at::date
       ) c ON c.day = d::date
       ORDER BY day`,
      [sid]
    );

    // إيراد هذا الشهر مقابل الشهر الماضي (نموّ %) — نبضة صحّة العمل بلمحة
    const months = await query(
      `SELECT
         COALESCE(SUM(total) FILTER (WHERE ${PAID} AND created_at >= date_trunc('month', now())), 0) AS this_month,
         COALESCE(SUM(total) FILTER (WHERE ${PAID} AND created_at >= date_trunc('month', now()) - interval '1 month'
                                       AND created_at < date_trunc('month', now())), 0) AS last_month
       FROM orders WHERE store_id = $1`,
      [sid]
    );

    // أعلى مدن التوصيل (طلبات مؤكّدة) — عدد ومبلغ، لتركيز التسويق/التسعير
    const cities = await query(
      `SELECT city, COUNT(*)::int AS orders, COALESCE(SUM(total), 0) AS amount
       FROM orders WHERE store_id = $1 AND ${PAID} AND COALESCE(city, '') <> ''
       GROUP BY city ORDER BY orders DESC, amount DESC LIMIT 6`,
      [sid]
    );

    // الزبائن المكرّرون: نسبة من طلبوا أكثر من مرة (بالهاتف) — مؤشّر الولاء/الاحتفاظ
    const repeat = await query(
      `SELECT COUNT(*)::int AS customers, COUNT(*) FILTER (WHERE cnt > 1)::int AS repeaters
       FROM (
         SELECT regexp_replace(customer_phone, '\\D', '', 'g') AS ph, COUNT(*) AS cnt
         FROM orders WHERE store_id = $1 AND ${PAID} AND COALESCE(customer_phone, '') <> ''
         GROUP BY 1
       ) x`,
      [sid]
    );

    const prod = await query('SELECT COUNT(*)::int AS c FROM products WHERE store_id = $1', [sid]);
    const visitsRow = await query('SELECT COALESCE(views, 0)::int AS v FROM stores WHERE id = $1', [sid]);

    // المنتجات قاربة النفاد (المتبقّي ≤ 3) — تنبيه للمالكة لإعادة التوفير قبل انتهائها.
    // نحسب المتبقّي: المخزون العام إن وُجد، وإلا مجموع كميات اللون/المقاس. (NULL = غير محدود → نتجاهله)
    const LOW = 3;
    const stockRows = await query(
      'SELECT id, name, stock, size_stock, color_stock FROM products WHERE store_id = $1',
      [sid]
    );
    const sumObj = (o) => Object.values(o || {}).reduce((a, b) => a + (Number(b) || 0), 0);
    const lowStock = stockRows.rows
      .map((p) => {
        let remaining = null;
        if (p.stock !== null && p.stock !== undefined) remaining = Number(p.stock);
        else {
          const cs = p.color_stock && typeof p.color_stock === 'object' ? p.color_stock : {};
          const ss = p.size_stock && typeof p.size_stock === 'object' ? p.size_stock : {};
          if (Object.keys(cs).length) remaining = Object.values(cs).reduce((sum, sizes) => sum + sumObj(sizes), 0);
          else if (Object.keys(ss).length) remaining = sumObj(ss);
        }
        return { id: p.id, name: p.name, remaining };
      })
      .filter((p) => p.remaining !== null && p.remaining <= LOW)
      .sort((a, b) => a.remaining - b.remaining)
      .slice(0, 12);

    // تقرير التحصيل الشهري حسب شركة التوصيل: الطلبات المسلّمة هذا الشهر (عدد + مجموع
    // شامل التوصيل) لكل شركة — لمطابقة المبالغ التي تحوّلها كل شركة لصاحب المتجر.
    const courier = await query(
      `SELECT CASE
           WHEN opost_tracking <> '' THEN 'optimus'
           WHEN eps_barcode <> '' THEN 'eps'
           WHEN gobox_barcode <> '' THEN 'gobox'
           ELSE 'none' END AS courier,
         COUNT(*)::int AS orders,
         COALESCE(SUM(total), 0) AS amount
       FROM orders
       WHERE store_id = $1 AND status = 'delivered'
         AND created_at >= date_trunc('month', now())
       GROUP BY 1 ORDER BY amount DESC`,
      [sid]
    );

    const t = totals.rows[0];
    const visitors = visitsRow.rows[0]?.v || 0;
    const abandonedCount = aband.rows[0].cnt;
    const abandonedValue = Number(aband.rows[0].val);
    // متوسّط قيمة الطلب (على الطلبات المؤكّدة)
    const aov = t.confirmed_orders > 0 ? Number(t.revenue) / t.confirmed_orders : 0;
    // نموّ الإيراد شهرياً (%): موجب = ارتفاع. لو الشهر الماضي صفر ولدينا إيراد الآن → 100%
    const thisMonth = Number(months.rows[0].this_month);
    const lastMonth = Number(months.rows[0].last_month);
    const monthGrowth = lastMonth > 0 ? Math.round(((thisMonth - lastMonth) / lastMonth) * 100) : (thisMonth > 0 ? 100 : 0);
    const rp = repeat.rows[0];
    const repeatRate = rp.customers > 0 ? Math.round((rp.repeaters / rp.customers) * 100) : 0;

    // ── الربح: على الطلبات المؤكّدة فقط (نفس أساس الإيراد) ──────────────────
    // نعرض ثلاثة أرقام بدل رقم واحد مضلّل: الربح المحسوب، وكم طلباً دخل الحساب،
    // وكم طلباً تعذّر حسابه لنقص تكلفة قطعة — كي تعرف المالكة أن الرقم جزئي.
    const costMap = await storeCostMap(sid);
    const paidRows = await query(
      `SELECT items, total, delivery_fee FROM orders WHERE store_id = $1 AND ${PAID}`,
      [sid]
    );
    let profitTotal = 0;
    let profitOrders = 0;
    let profitMissing = 0;
    let profitEstimated = 0;
    for (const row of paidRows.rows) {
      const p = orderProfit({ items: row.items, total: Number(row.total), deliveryFee: Number(row.delivery_fee || 0) }, costMap);
      if (!p.complete) { profitMissing += 1; continue; }
      profitTotal += p.profit;
      profitOrders += 1;
      if (!p.exact) profitEstimated += 1;
    }
    profitTotal = Math.round(profitTotal * 100) / 100;
    // قمع التحويل: زوّار → بدؤوا الطلب (سلة متروكة + طلبات فعلية) → أتمّوا الطلب →
    // تسلّموا. أرقام حقيقية من بياناتك — تُظهر أين يتسرّب الزبائن قبل الشراء.
    const funnel = {
      visitors,
      startedCheckout: t.total_orders + abandonedCount,
      orders: t.total_orders,
      delivered: t.delivered_orders,
    };
    res.json({
      revenue: Number(t.revenue),
      totalOrders: t.total_orders,
      newOrders: t.new_orders,
      confirmedOrders: t.confirmed_orders,
      deliveredOrders: t.delivered_orders,
      cancelledOrders: t.cancelled_orders,
      productsCount: prod.rows[0].c,
      visitors,
      abandonedCount,
      abandonedValue,
      funnel,
      topProducts: top.rows.map((r) => ({ name: r.name, qty: r.qty })),
      daily: daily.rows.map((r) => ({ day: r.day, orders: r.orders, revenue: Number(r.revenue) })),
      lowStock,
      courierMonth: courier.rows.map((r) => ({ courier: r.courier, orders: r.orders, amount: Number(r.amount) })),
      aov,
      thisMonth,
      lastMonth,
      monthGrowth,
      topCities: cities.rows.map((r) => ({ city: r.city, orders: r.orders, amount: Number(r.amount) })),
      repeatRate,
      repeatCustomers: rp.repeaters,
      totalCustomers: rp.customers,
      profit: profitTotal,
      profitOrders,          // طلبات دخلت حساب الربح
      profitMissing,         // طلبات تعذّر حسابها (قطعة بلا سعر تكلفة)
      profitEstimated,       // منها ما حُسب بتكلفة اليوم لا بلقطة وقت البيع
      productsWithCost: costMap.size,
      stockRequestsPending,
      stockRequestsReady,
    });
  } catch (err) {
    next(err);
  }
}

// التحقق من حالة الدفع بعد العودة من Paytabs (أو Lahza كاحتياط)
export async function verify(req, res, next) {
  const { reference } = req.params;
  try {
    const orderRes = await query(
      `SELECT o.*, s.lahza_subaccount, s.name AS store_name, s.slug AS store_slug, s.whatsapp AS store_whatsapp
         FROM orders o JOIN stores s ON s.id = o.store_id WHERE o.reference = $1`,
      [reference]
    );
    const order = orderRes.rows[0];
    if (!order) return res.status(404).json({ error: 'الطلب غير موجود.' });

    // لقطةُ الطلبِ ترجعُ مع نتيجةِ الدفع: صفحةُ العودةِ تبني منها شهادةَ الشراءِ
    // فوراً، بلا سؤالٍ ثانٍ وبلا أن تعتمدَ على سلّةٍ فُرِّغت لحظةَ التحويلِ للبنك.
    // المرجعُ عشوائيٌّ (٨٠ بت) ولا يحملُه إلّا صاحبُ الطلب، فهو مفتاحُ قراءته.
    const snapshot = () => ({
      reference: order.reference,
      items: order.items,
      total: Number(order.total),
      deliveryFee: Number(order.delivery_fee || 0),
      discount: Number(order.discount || 0),
      couponCode: order.coupon_code || '',
      customerName: order.customer_name || '',
      customerPhone: order.customer_phone || '',
      city: order.city || '',
      area: order.area || '',
      address: order.address || '',
      notes: order.notes || '',
      createdAt: order.created_at,
      paymentMethod: order.payment_method || 'cod',
      // قسمةُ المبلغ — تأتي من الخادمِ محسوبةً كي لا تُعيدَ الواجهةُ حسابَها
      // فيفترقَ رقمٌ عن رقم: ما سُدِّد بالبطاقة، وما يُدفَعُ للمندوبِ عند الباب.
      paidOnline: paidOnline(order),
      codDue: codAmount(order),
      storeName: order.store_name || '',
      storeSlug: order.store_slug || '',
      storeWhatsapp: order.store_whatsapp || '',
    });

    if (order.status === 'paid' || order.status === 'new') {
      return res.json({ status: order.status === 'new' ? 'paid' : order.status, total: Number(order.total), order: snapshot() });
    }

    // البوّابةُ تُعرَفُ من تسجيلِ المتجرِ لا من شكلِ المرجع: متجرٌ له حسابٌ فرعيٌّ
    // عند Lahza مرَّ دفعُه بها، وإلّا فبـ PayTabs. ولولا هذا لسألنا PayTabs عن
    // مرجعٍ ليس لها فردَّت بالنفي، فحُسِبَ الطلبُ فاشلاً وهو مدفوع.
    const viaLahza = Boolean(order.lahza_subaccount && isLahzaConfigured());

    if (!viaLahza && order.tran_ref && isPlatformPaytabsConfigured()) {
      const result = await queryPlatformTransaction(order.tran_ref);
      const paid = isPaymentSuccess(result);
      if (paid) {
        await query("UPDATE orders SET status = 'new' WHERE reference = $1 AND status = 'pending'", [reference]);
        notifyOwnerNewOrder(order.store_id, { name: order.customer_name, phone: order.customer_phone, city: order.city, items: order.items, total: Number(order.total) }).catch(() => {});
        clearAbandoned(order.store_id, order.customer_phone);
        return res.json({ status: 'paid', total: Number(order.total), order: snapshot() });
      }
      await query("UPDATE orders SET status = 'failed' WHERE reference = $1 AND status = 'pending'", [reference]);
      return res.json({ status: 'failed', total: Number(order.total) });
    }

    // Lahza — المسارُ الأساسيُّ للمتاجرِ ذاتِ الحسابِ الفرعيّ، والاحتياطُ للطلباتِ القديمة
    if (isLahzaConfigured()) {
      const result = await verifyTransaction(order.tran_ref || reference);
      const paid = result?.data?.status === 'success';
      if (paid) {
        await query("UPDATE orders SET status = 'new' WHERE reference = $1 AND status = 'pending'", [reference]);
        notifyOwnerNewOrder(order.store_id, { name: order.customer_name, phone: order.customer_phone, city: order.city, items: order.items, total: Number(order.total) }).catch(() => {});
        clearAbandoned(order.store_id, order.customer_phone);
        return res.json({ status: 'paid', total: Number(order.total), order: snapshot() });
      }
      await query("UPDATE orders SET status = 'failed' WHERE reference = $1 AND status = 'pending'", [reference]);
      return res.json({ status: 'failed', total: Number(order.total) });
    }

    res.status(503).json({ error: 'الدفع غير مُفعّل.' });
  } catch (err) {
    next(err);
  }
}

// Paytabs server-to-server callback — يُستدعى من Paytabs بعد إتمام الدفع.
//
// جسمُ الطلبِ لا يُصدَّق: أيُّ أحدٍ يقدرُ أن يبعثَ إلى هذا المسارِ «response_status: A»
// برقمِ طلبِه فيصيرَ مدفوعاً بلا شيقل. فالجسمُ يُستعمَلُ لمعرفةِ أيِّ طلبٍ فقط، والحكمُ
// لسؤالِ PayTabs من خادمِنا: عمليّةٌ مقبولة، لنفسِ المرجع، وبنفسِ المبلغ المطلوب.
export async function paytabsCallback(req, res) {
  const { tran_ref, cart_id } = req.body || {};
  if (!isPlatformPaytabsConfigured()) return res.status(404).json({ error: 'not found' });
  if (!tran_ref || !cart_id) return res.status(400).json({ error: 'missing data' });
  if (!callbackSignatureOk(req.rawBody, req.headers.signature)) return res.status(401).json({ error: 'bad signature' });
  try {
    const orderRes = await query(
      'SELECT id, store_id, customer_name, customer_phone, city, items, total, delivery_fee, payment_method, status FROM orders WHERE reference = $1',
      [String(cart_id)]
    );
    const order = orderRes.rows[0];
    if (!order) return res.status(404).json({ error: 'order not found' });
    if (order.status !== 'pending') return res.json({ ok: true });

    const { paid, declined } = await confirmPlatformPayment({
      tranRef: tran_ref, cartId: cart_id, amount: paidOnline(order), currency: 'ILS',
    });
    if (paid) {
      const up = await query(
        "UPDATE orders SET status = 'new', tran_ref = $1 WHERE id = $2 AND status = 'pending' RETURNING id",
        [String(tran_ref), order.id]
      );
      if (up.rows[0]) {
        notifyOwnerNewOrder(order.store_id, { name: order.customer_name, phone: order.customer_phone, city: order.city, items: order.items, total: Number(order.total) }).catch(() => {});
        clearAbandoned(order.store_id, order.customer_phone);
      }
    } else if (declined) {
      await query("UPDATE orders SET status = 'failed' WHERE id = $1 AND status = 'pending'", [order.id]);
    }
    res.json({ ok: true });
  } catch (e) {
    console.error('paytabs callback:', e.message);
    res.status(500).json({ error: 'internal' });
  }
}

// إحصاءُ الزبائن بمفتاحِ الرقمِ المحلّيّ (آخرُ تسعِ خانات): «0591234567» و«+970591234567»
// زبونةٌ واحدة. المبيعاتُ ما تأكّد وما بعده، كما في كلِّ إحصاءاتِ المتجر.
const SOLD = "status IN ('confirmed','shipped','delivered')";
async function customerStats(storeId, keys) {
  const list = [...new Set(keys.filter(Boolean))];
  if (!list.length) return {};
  try {
    const r = await query(
      `SELECT ${PHONE9('customer_phone')} AS k,
              COUNT(*)::int AS orders,
              COUNT(*) FILTER (WHERE ${SOLD})::int AS done,
              COUNT(*) FILTER (WHERE status = 'cancelled')::int AS cancelled,
              COALESCE(SUM(total) FILTER (WHERE ${SOLD}), 0)::float AS spent,
              MIN(created_at) AS first_at
         FROM orders
        WHERE store_id = $1 AND ${PHONE9('customer_phone')} = ANY($2)
        GROUP BY 1`,
      [storeId, list]
    );
    return Object.fromEntries(r.rows.map((x) => [x.k, {
      orders: x.orders, done: x.done, cancelled: x.cancelled, spent: Number(x.spent), firstAt: x.first_at,
    }]));
  } catch (e) {
    console.error('customerStats:', e.message);
    return {};
  }
}

// GET /api/orders/customer?phone= — ملفُّ زبونةٍ واحدة مع آخرِ طلباتِها (لرأسِ المحادثة)
export async function getCustomer(req, res, next) {
  try {
    const store = await getUserStore(req.user.id);
    if (!store) return res.status(404).json({ error: 'لا يوجد متجر.' });
    const key = phoneKey(req.query.phone);
    if (!key) return res.json({ customer: null });
    const stats = (await customerStats(store.id, [key]))[key];
    if (!stats) return res.json({ customer: null });
    const recent = await query(
      `SELECT id, reference, status, total, created_at, customer_name
         FROM orders
        WHERE store_id = $1 AND ${PHONE9('customer_phone')} = $2
        ORDER BY created_at DESC LIMIT 5`,
      [store.id, key]
    );
    res.json({
      customer: {
        ...stats,
        phone: key,
        name: recent.rows[0]?.customer_name || '',
        recent: recent.rows.map((o) => ({
          id: o.id, reference: o.reference || '', status: o.status, total: Number(o.total), createdAt: o.created_at,
        })),
      },
    });
  } catch (err) {
    next(err);
  }
}

// GET /api/orders/customers — كلُّ زبائنِ المتجرِ مجمّعين برقمِهم، الأكثرُ شراءً أوّلاً.
// منها تعرفُ التاجرةُ مين رجعت تشتري ومين اشترت مرّة وغابت، وتبعثُ لها عرضاً.
export async function listCustomers(req, res, next) {
  try {
    const store = await getUserStore(req.user.id);
    if (!store) return res.status(404).json({ error: 'لا يوجد متجر.' });
    const r = await query(
      `SELECT ${PHONE9('customer_phone')} AS k,
              (ARRAY_AGG(customer_name ORDER BY created_at DESC))[1] AS name,
              (ARRAY_AGG(customer_phone ORDER BY created_at DESC))[1] AS phone,
              (ARRAY_AGG(city ORDER BY created_at DESC))[1] AS city,
              COUNT(*)::int AS orders,
              COUNT(*) FILTER (WHERE ${SOLD})::int AS done,
              COUNT(*) FILTER (WHERE status = 'cancelled')::int AS cancelled,
              COALESCE(SUM(total) FILTER (WHERE ${SOLD}), 0)::float AS spent,
              MIN(created_at) AS first_at,
              MAX(created_at) AS last_at
         FROM orders
        WHERE store_id = $1 AND status NOT IN ('pending','failed')
          AND customer_phone IS NOT NULL AND customer_phone <> ''
        GROUP BY 1
        ORDER BY spent DESC, orders DESC, last_at DESC
        LIMIT 2000`,
      [store.id]
    );
    const book = await loadWaBook(store.id).catch(() => ({}));
    res.json({
      customers: r.rows.filter((x) => phoneKey(x.phone)).map((x) => ({
        key: x.k, name: x.name || '', phone: x.phone, city: x.city || '', wa: book[x.k] || '',
        orders: x.orders, done: x.done, cancelled: x.cancelled, spent: Number(x.spent),
        firstAt: x.first_at, lastAt: x.last_at,
      })),
    });
  } catch (err) {
    next(err);
  }
}

// PUT /api/orders/whatsapp — { phone, wa }: حفظُ رقمِ واتساب الزبونِ الذي انفتحت
// عليه المحادثةُ فعلاً. wa فارغٌ يمحو المحفوظَ (لتعادَ التجربة).
export async function setCustomerWa(req, res, next) {
  try {
    const store = await getUserStore(req.user.id);
    if (!store) return res.status(404).json({ error: 'لا يوجد متجر.' });
    const key = phoneKey(req.body?.phone);
    if (!key) return res.status(400).json({ error: 'رقم الزبون غير صالح.' });
    const raw = String(req.body?.wa || '');
    const wa = raw ? validWa(raw, key) : '';
    if (raw && !wa) return res.status(400).json({ error: 'رقم الواتساب لا يطابق رقم الزبون.' });
    await saveWa(store.id, key, wa);
    res.json({ ok: true, key, wa });
  } catch (err) {
    next(err);
  }
}

// طلبات متجر المستخدم الحالي
export async function listMyOrders(req, res, next) {
  try {
    const store = await getUserStore(req.user.id);
    if (!store) return res.status(404).json({ error: 'لا يوجد متجر.' });
    const r = await query(
      `SELECT id, reference, customer_name, customer_phone, items, total, currency, status, created_at,
              city, area, address, notes, delivery_fee, coupon_code, discount, payment_method,
              opost_tracking, opost_status, eps_barcode, eps_status, gobox_barcode, gobox_status, status_at
       FROM orders WHERE store_id = $1 ORDER BY created_at DESC LIMIT 200`,
      [store.id]
    );
    // تكاليف المنتجات الحالية — تُستعمل فقط للطلبات القديمة التي بلا لقطة تكلفة
    const costMap = await storeCostMap(store.id);
    // أرقامُ واتساب التي أكّدتها التاجرةُ لزبائنِها (انظر utils/waBook.js)
    const waBook = await loadWaBook(store.id);
    // ملفُّ كلِّ زبونةٍ في القائمة: كم طلبت من هذا المتجرِ وكم صرفت — عبر كلِّ طلباتِها
    // لا المئتين المعروضةِ وحدَها. فتعرفُ التاجرةُ الزبونةَ الراجعةَ من أوّلِ نظرة.
    const customers = await customerStats(store.id, r.rows.map((o) => phoneKey(o.customer_phone)));
    res.json({
      waBook,
      customers,
      orders: r.rows.map((o) => ({
        id: o.id,
        // رقم الطلب القصير (BZ-XXXX) هو ما يراه الزبون ويتتبّع به — لم يكن يُرسَل
        // للوحة، فكانت تعرض معرّف UUID طويلاً ويفشل البحث برقم الطلب.
        reference: o.reference || '',
        customerName: o.customer_name,
        customerPhone: o.customer_phone,
        customerWa: waBook[phoneKey(o.customer_phone)] || '',
        customerKey: phoneKey(o.customer_phone),
        items: o.items,
        total: Number(o.total),
        deliveryFee: Number(o.delivery_fee || 0),
        couponCode: o.coupon_code || '',
        discount: Number(o.discount || 0),
        currency: o.currency,
        status: o.status,
        // طريقةُ الدفع: لم تكن تصلُ اللوحةَ أصلاً، فكانت الفاتورةُ تقولُ «الدفع
        // عند الاستلام» لطلبٍ سُدِّد بالبطاقة، ولا شيءَ بالقائمةِ يُفرّقُ بينهما.
        paymentMethod: o.payment_method || 'cod',
        // ما قُبِضَ إلكترونيّاً وما بقي يُحصَّلُ عند الباب — بنفسِ قاعدةِ الخادمِ
        // التي تُرسَلُ لشركةِ التوصيل، فلا يختلفُ ما تراه التاجرةُ عمّا يُحصَّل.
        paidOnline: paidOnline(o),
        codDue: codAmount(o),
        city: o.city || '',
        area: o.area || '',
        address: o.address || '',
        notes: o.notes || '',
        opostTracking: o.opost_tracking || '',
        opostStatus: o.opost_status || '',
        epsTracking: o.eps_barcode || '',
        epsStatus: o.eps_status || '',
        goboxTracking: o.gobox_barcode || '',
        goboxStatus: o.gobox_status || '',
        createdAt: o.created_at,
        // متى بلغَ الطلبُ كلَّ مرحلة { confirmed: وقت, shipped: وقت, … } — تحتَ شريطِ المراحل
        statusAt: o.status_at && typeof o.status_at === 'object' ? o.status_at : {},
        // الربح: دقيق للطلبات الجديدة (لقطة تكلفة)، تقديري للقديمة، وفارغ إن نقصت تكلفة قطعة
        ...(() => {
          const p = orderProfit({ items: o.items, total: Number(o.total), deliveryFee: Number(o.delivery_fee || 0) }, costMap);
          return { cogs: p.cogs, profit: p.profit, profitExact: p.exact };
        })(),
      })),
    });
  } catch (err) {
    next(err);
  }
}
