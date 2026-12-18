import { query } from '../config/db.js';
import { mapProduct } from './product.controller.js';
import { activeStoreSql } from '../utils/subscription.js';
import { loadBot, botActiveNow, agentReply, countReply } from '../utils/salesAgent.js';
import { aiCacheKey, aiCacheGet, aiCacheSet } from '../utils/aiCache.js';

// مساعِدة التسوّق الذكية — ترشّح للزبونة قطعاً من منتجات هذا المتجر فقط (grounding).
// تعمل بثلاث طبقات حسب المتوفّر، فلا تتعطّل أبداً وتشتغل مجاناً افتراضياً:
//   1) بلا أي مفتاح → محرّك ترشيح بقواعد ذكية (مجاني للأبد، بلا حدود).
//   2) GEMINI_API_KEY → ذكاء اصطناعي مجاني من Google.
//   3) ANTHROPIC_API_KEY → Claude (أرقى جودة).
// المفاتيح تبقى على الخادم ولا تصل المتصفّح. لو فشل مزوّد الذكاء نسقط للقواعد تلقائياً.

const MAX_PRODUCTS = 60;   // سقف الكتالوج الكامل (للمحرّك المجاني — بلا توكنات)
const AI_CATALOG = 40;     // سقف الكتالوج المُمرَّر للذكاء (أقل توكنات)
const MAX_MESSAGES = 10;   // سقف رسائل المحادثة المخزّنة
const AI_HISTORY = 6;      // آخر رسائل تُرسل للذكاء (توفير توكن)
const TOP_N = 6;           // عدد القطع المقترحة كحدّ أقصى
const CATALOG_TTL = 3 * 60 * 1000; // كاش الكتالوج لكل متجر (يقلّل ضغط القاعدة)

// كاش كتالوج بالذاكرة لكل متجر — معزول تماماً بمفتاح السلَگ (لا تشابك بين المتاجر)
const catalogCache = new Map(); // slug -> { rows, ts }

const CATALOG_SELECT = `
  SELECT p.id, p.name, p.description, p.category, p.department, p.price, p.old_price, p.sale_ends_at,
         p.size, p.color, p.stock, p.featured,
         s.slug AS store_slug, s.name AS store_name
  FROM products p
  JOIN stores s ON s.id = p.store_id AND p.hidden_at IS NULL
  JOIN users u ON u.id = s.user_id
`;

function onSale(p) {
  const old = p.old_price != null ? Number(p.old_price) : null;
  const ends = p.sale_ends_at ? new Date(p.sale_ends_at) : null;
  return Boolean(ends && ends > new Date() && old && old > Number(p.price));
}

// ───────────────────── أدوات نصّية عربية ─────────────────────
function normalizeAr(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[ً-ْ]/g, '')       // إزالة التشكيل
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ـ/g, '')                      // التطويل
    .trim();
}
function hasArabic(s) { return /[؀-ۿ]/.test(String(s || '')); }

// ───────────────────── محرّك القواعد (الطبقة المجانية) ─────────────────────

// فئة المطابقة: قطعةٌ بقسم الأحذية أو الإكسسوارات تُطابَق بفئة قسمها العامّة مهما
// كانت فئتها عند التاجرة («كعب عالي» فئةٌ خاصّة بمتجرٍ واحد لا تعرفها الكلمات)
const effCat = (p) => (p.department === 'shoes' ? 'shoes' : p.department === 'accessories' ? 'accessory' : p.category);

// مرادفات الفئات (عربي/إنجليزي) → مفتاح الفئة
const CAT_WORDS = {
  abaya: ['عبايه', 'عباءه', 'عباية', 'abaya', 'abayas'],
  set: ['طقم', 'سيت', 'تنوره وبلوزه', 'set', 'co-ord', 'twopiece', 'two-piece'],
  dress: ['فستان', 'فساتين', 'سهره', 'dress', 'dresses', 'gown'],
  hijab: ['حجاب', 'طرحه', 'شيله', 'اسدال', 'خمار', 'hijab', 'scarf', 'veil'],
  trench: ['ترنش', 'معطف', 'كوت', 'بالطو', 'trench', 'coat'],
  jacket: ['جاكيت', 'جاكت', 'جكيت', 'بليزر', 'jacket', 'blazer'],
  shirt: ['قميص', 'بلوزه', 'توب', 'shirt', 'blouse', 'top'],
  // الفئتان العامّتان لقسمَي الأحذية والإكسسوارات
  shoes: ['حذاء', 'احذيه', 'جزمه', 'كندره', 'صباط', 'كعب', 'صندل', 'شبشب', 'بوت', 'بوط', 'سنيكرز', 'shoe', 'shoes', 'heels', 'sandal', 'sandals', 'boots', 'sneakers'],
  accessory: ['اكسسوار', 'اكسسوارات', 'شنطه', 'حقيبه', 'جزدان', 'ساعه', 'عقد', 'خاتم', 'اسواره', 'حلق', 'نظاره', 'حزام', 'accessory', 'accessories', 'bag', 'handbag', 'watch', 'necklace', 'ring', 'bracelet', 'earrings', 'sunglasses', 'belt'],
};

// أكملي الإطلالة: كل فئة → فئات تنسّق معها (لاقتراح إطلالة كاملة بدل قطعة واحدة)
const COMPLEMENT = {
  dress: ['jacket', 'hijab', 'shoes', 'accessory'],
  abaya: ['hijab', 'shoes', 'accessory'],
  set: ['jacket', 'hijab'],
  trench: ['dress', 'shirt'],
  jacket: ['dress', 'shirt'],
  shirt: ['jacket', 'trench'],
  hijab: ['abaya', 'dress'],
  shoes: ['dress', 'accessory'],
  accessory: ['dress', 'shoes'],
};

// مناسبات → فئات مرجّحة
const OCCASION_CAT = {
  wedding: { words: ['عرس', 'زفاف', 'خطوبه', 'سهره', 'حفله', 'مناسبه', 'عيد', 'wedding', 'party', 'evening', 'engagement', 'gala'], cats: ['dress', 'abaya', 'set'] },
  everyday: { words: ['يومي', 'كاجوال', 'مريح', 'بيت', 'casual', 'everyday', 'comfy', 'daily'], cats: ['shirt', 'set', 'jacket'] },
  work: { words: ['شغل', 'دوام', 'عمل', 'مكتب', 'رسمي', 'work', 'office', 'formal'], cats: ['set', 'shirt', 'trench'] },
  winter: { words: ['شتا', 'شتاء', 'برد', 'دفا', 'winter', 'cold'], cats: ['trench', 'jacket', 'abaya'] },
  summer: { words: ['صيف', 'صيفي', 'حر', 'summer'], cats: ['dress', 'shirt', 'set'] },
};

// ألوان (مرادفات) → كلمة قياسية تُطابَق مع نص لون المنتج
const COLOR_WORDS = {
  اسود: ['اسود', 'سوداء', 'black'], ابيض: ['ابيض', 'بيضاء', 'white', 'اوف وايت', 'off white'],
  احمر: ['احمر', 'حمراء', 'red'], وردي: ['وردي', 'زهري', 'روز', 'بينك', 'pink', 'rose'],
  ازرق: ['ازرق', 'زرقاء', 'blue', 'سماوي', 'لبني', 'sky'], كحلي: ['كحلي', 'نيلي', 'navy'],
  اخضر: ['اخضر', 'خضراء', 'green', 'زيتي', 'olive'], بيج: ['بيج', 'جملي', 'beige', 'nude', 'نهدي', 'نود'],
  ذهبي: ['ذهبي', 'gold', 'golden'], فضي: ['فضي', 'silver'],
  بني: ['بني', 'brown', 'كافيه', 'بنّي'], رمادي: ['رمادي', 'gray', 'grey', 'شاركول', 'charcoal', 'رصاصي'],
  بنفسجي: ['بنفسجي', 'موف', 'purple', 'lilac', 'ليلكي'], اصفر: ['اصفر', 'yellow'],
  خمري: ['خمري', 'عنابي', 'نبيتي', 'maroon', 'burgundy', 'wine'],
  برتقالي: ['برتقالي', 'orange', 'مشمشي'], تركوازي: ['تركواز', 'تركوازي', 'turquoise', 'teal'],
  كريمي: ['كريمي', 'عاجي', 'cream', 'ivory'], فوشي: ['فوشي', 'فوشيا', 'fuchsia', 'magenta'],
};

// كلمات التحية والشكر (دردشة بلا نيّة شراء)
const GREET_WORDS = ['مرحبا', 'مرحبتين', 'هلا', 'اهلا', 'اهلين', 'السلام', 'سلام', 'صباح', 'مساء', 'هاي', 'هلو', 'كيفك', 'شلونك', 'شخبارك', 'وينك', 'hi', 'hello', 'hey', 'yo'];
const THANKS_WORDS = ['شكرا', 'شكرن', 'مشكوره', 'مشكور', 'يسلمو', 'تسلمي', 'يعطيك', 'ثانكس', 'thanks', 'thank', 'thx'];
const INTENT_WORDS = ['رخيص', 'ارخص', 'اقتصادي', 'ميزانيه', 'فخم', 'فخامه', 'راقي', 'غالي', 'فاخر', 'عرض', 'عروض', 'خصم', 'تخفيض', 'تنزيلات', 'مقاس', 'نمره', 'لون', 'cheap', 'budget', 'affordable', 'luxury', 'elegant', 'sale', 'offer', 'discount', 'size', 'color', 'colour'];

// هل في النصّ أي إشارة شراء (فئة/مناسبة/لون/سعر/مقاس)؟
function hasShoppingIntent(q) {
  const all = [
    ...Object.values(CAT_WORDS).flat(),
    ...Object.values(OCCASION_CAT).flatMap((o) => o.words),
    ...Object.values(COLOR_WORDS).flat(),
    ...INTENT_WORDS,
  ];
  return all.some((w) => q.includes(normalizeAr(w)));
}

// التحيّةُ كلمةٌ قائمةٌ بذاتِها لا حروفٌ داخلَ كلمة. كان الفحصُ بـincludes فصارَ
// «استلام» فيها «سلام»، و«رسالة» فيها «سلا». الحدُّ يُحسَبُ بأنفسِنا لأنّ \b
// مبنيٌّ على ASCII ولا يرى العربيّة.
function hasWord(q, word) {
  const w = normalizeAr(word).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{M}])${w}(?![\\p{L}\\p{M}])`, 'u').test(q);
}

// تصنيف الدردشة: تحية/شكر فقط إن لم تتضمّن أي نيّة شراء
export function smalltalkType(text) {
  const q = normalizeAr(text);
  if (hasShoppingIntent(q)) return null;
  if (GREET_WORDS.some((w) => hasWord(q, w))) return 'greet';
  if (THANKS_WORDS.some((w) => hasWord(q, w))) return 'thanks';
  return null;
}

function smalltalkReply(type, lang) {
  const en = lang === 'en';
  if (type === 'thanks') {
    return en ? "You're most welcome 🌷 Happy to help anytime. Want me to suggest something else?"
              : 'العفو حبيبتي 🌷 دايماً بالخدمة. بتحبي أرشّحلك شي ثاني؟';
  }
  return en ? "Hello and welcome 🌷 I'm your style assistant — tell me the occasion or the kind of piece you're after and I'll find the best options for you."
            : 'أهلاً وسهلاً فيكِ 🌷 أنا مساعِدة الأناقة — قوليلي عن أي مناسبة أو نوع قطعة بتدوّري عليها وأرشّحلك أحلى الخيارات.';
}

export function ruleBasedRecommend(rows, lastUserMsg, lang) {
  const q = normalizeAr(lastUserMsg);
  const en = lang === 'en';

  // كشف النيّة
  const wantedCats = new Set();
  for (const [cat, words] of Object.entries(CAT_WORDS)) {
    if (words.some((w) => q.includes(normalizeAr(w)))) wantedCats.add(cat);
  }
  const occasionCats = new Set();
  let occasionLabel = '';
  for (const o of Object.values(OCCASION_CAT)) {
    if (o.words.some((w) => q.includes(normalizeAr(w)))) {
      o.cats.forEach((c) => occasionCats.add(c));
      if (!occasionLabel) occasionLabel = o.words[0];
    }
  }
  const wantedColors = [];
  for (const [canon, words] of Object.entries(COLOR_WORDS)) {
    if (words.some((w) => q.includes(normalizeAr(w)))) wantedColors.push(canon);
  }
  const wantCheap = ['رخيص', 'ارخص', 'اقتصادي', 'ميزانيه', 'بسيط', 'cheap', 'budget', 'affordable'].some((w) => q.includes(normalizeAr(w)));
  const wantLux = ['فخم', 'فخامه', 'راقي', 'غالي', 'فاخر', 'luxury', 'elegant', 'premium'].some((w) => q.includes(normalizeAr(w)));
  const wantSale = ['عرض', 'عروض', 'خصم', 'تخفيض', 'تنزيلات', 'sale', 'offer', 'discount'].some((w) => q.includes(normalizeAr(w)));

  const maxPrice = Math.max(1, ...rows.map((p) => Number(p.price)));

  const scored = rows.map((p) => {
    let score = 0;
    const cat = effCat(p);
    if (wantedCats.has(cat)) score += 6;
    if (occasionCats.has(cat)) score += 3;

    if (wantedColors.length) {
      const col = normalizeAr(`${p.color} ${p.name} ${p.description || ''}`);
      if (wantedColors.some((c) => col.includes(c) || COLOR_WORDS[c].some((w) => col.includes(normalizeAr(w))))) score += 5;
    }
    if (wantSale && onSale(p)) score += 5;
    if (p.featured) score += 1;

    // مطابقة كلمات حرّة من الاسم/الوصف
    const hay = normalizeAr(`${p.name} ${p.description || ''}`);
    q.split(/\s+/).filter((w) => w.length >= 3).forEach((w) => { if (hay.includes(w)) score += 1; });

    // نيّة السعر
    if (wantCheap) score += (1 - Number(p.price) / maxPrice) * 3;
    if (wantLux) score += (Number(p.price) / maxPrice) * 2 + (p.featured ? 1 : 0);

    if (p.stock === 0) score -= 8; // المتوفّر أولاً
    return { p, score };
  });

  // دوال مطابقة دقيقة للون/الفئة على مستوى القطعة
  // نقرأ اللون من حقل اللون + اسم المنتج + وصفه (مثل "ترانش كوت خمري")
  const itemColor = (p) => {
    if (!wantedColors.length) return false;
    const col = normalizeAr(`${p.color} ${p.name} ${p.description || ''}`);
    return wantedColors.some((c) => col.includes(c) || COLOR_WORDS[c].some((w) => col.includes(normalizeAr(w))));
  };
  const itemCat = (p) => wantedCats.has(effCat(p));

  const askedColor = wantedColors.length > 0;
  const askedCat = wantedCats.size > 0;

  let picks = scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score);

  // أولوية صارمة: نطابق اللون و/أو الفئة المطلوبة فعلياً، فلا نعرض لوناً/نوعاً غلط كأنه مطابق
  const both = picks.filter((s) => itemColor(s.p) && itemCat(s.p));
  const colorOnly = picks.filter((s) => itemColor(s.p));
  const catOnly = picks.filter((s) => itemCat(s.p));
  if (askedColor && askedCat && both.length) picks = both;
  else if (askedColor && colorOnly.length) picks = colorOnly;
  else if (askedCat && catOnly.length) picks = catOnly;

  // لا شيء طابق إطلاقاً → أبرز القطع (مميّزة ثم المتوفّر أولاً)
  if (picks.length === 0) {
    picks = [...scored].sort((a, b) => (b.p.featured - a.p.featured) || (a.p.stock === 0 ? 1 : -1));
  }

  // أكملي الإطلالة: إن طُلبت فئة واحدة وتوفّرت لها قطع، نُكمل الترشيح بقطعة أو
  // قطعتين من فئة منسّقة (فستان → جاكيت/حجاب) لتكوين إطلالة كاملة — يرفع قيمة الطلب.
  const mainPicks = picks.slice(0, TOP_N);
  let finalPicks = mainPicks;
  let looked = false;
  if (askedCat && wantedCats.size === 1 && mainPicks.length) {
    const compCats = COMPLEMENT[[...wantedCats][0]] || [];
    const already = new Set(mainPicks.map((s) => String(s.p.id)));
    const comps = scored
      .filter((s) => compCats.includes(effCat(s.p)) && s.p.stock !== 0 && !already.has(String(s.p.id)))
      .sort((a, b) => (b.p.featured - a.p.featured) || (b.score - a.score))
      .slice(0, 2);
    if (comps.length) {
      finalPicks = [...mainPicks.slice(0, Math.max(1, TOP_N - comps.length)), ...comps];
      looked = true;
    }
  }
  const ids = finalPicks.map((s) => String(s.p.id));

  // رسالة صادقة بحسب ما أمكن تلبيته فعلاً (لا ندّعي مطابقة غير موجودة)
  const colorMissing = askedColor && colorOnly.length === 0;
  const catMissing = askedCat && catOnly.length === 0;
  let reply;
  if (en) {
    if (colorMissing) reply = "I couldn't find that exact color 🌷 here are the closest pieces — or try another color, or message the store.";
    else if (catMissing) reply = "We don't have that exact type right now 🌷 here are the closest pieces you might like.";
    else if (askedColor || askedCat || occasionCats.size || wantSale) reply = 'Here are pieces that match what you asked for 🌷 want me to refine by size or budget?';
    else reply = "Here are some of our standout pieces 🌷 tell me the occasion, a color, or your budget and I'll narrow it down.";
  } else {
    if (colorMissing) reply = 'ما لقيت قطع باللون اللي طلبتيه بالضبط 🌷 بس هاي أقرب الخيارات — جرّبي لون ثاني أو راسلي المتجر.';
    else if (catMissing) reply = 'ما عندنا قطع من هالنوع حالياً 🌷 بس هاي أقرب القطع اللي ممكن تعجبك.';
    else if (askedColor || askedCat || occasionCats.size || wantSale) reply = 'اخترتلك هالقطع اللي بتناسب طلبك 🌷 إذا بتحبي حدّديلي المقاس أو ميزانيتك وبضبّطلك أكثر.';
    else reply = 'تفضّلي أبرز القطع عنا 🌷 قوليلي المناسبة أو لون أو ميزانيتك وبرشّحلك بدقة أكبر.';
  }
  // ملاحظة "أكملي الإطلالة" عند إضافة قطع منسّقة (لا نضيفها عند تعذّر المطابقة)
  if (looked && !colorMissing && !catMissing) {
    reply += en ? ' ✨ I also added a couple of pieces that pair beautifully for a complete look.'
                : ' ✨ وضفتلك كمان قطع تنسّق معها لإطلالة كاملة.';
  }
  return { reply, ids };
}

// ───────────────────── الطبقة الذكية (اختيارية) ─────────────────────
function catalogLine(p, withStore = false) {
  const price = Number(p.price);
  const desc = (p.description || '').replace(/\s+/g, ' ').trim().slice(0, 55);
  const parts = [`id:${p.id}`, `الاسم:${p.name}`, `الفئة:${p.category}`,
    onSale(p) ? `السعر:${price} (كان ${Number(p.old_price)} — عرض)` : `السعر:${price}`];
  if (withStore && p.store_name) parts.push(`المتجر:${p.store_name}`);
  if (p.color) parts.push(`الألوان:${p.color}`);
  if (p.size) parts.push(`المقاسات:${p.size}`);
  parts.push(p.stock === 0 ? 'التوفّر:نفد' : 'التوفّر:متوفّر');
  if (desc) parts.push(`الوصف:${desc}`);
  return '- ' + parts.join(' | ');
}

function systemPrompt(storeName, rows, marketplace = false) {
  const who = marketplace
    ? `أنتِ "مساعِدة بازارا" — خبيرة أزياء في سوق "بازارا" الذي يضمّ عدّة متاجر أزياء نسائية فاخرة. ترشّحين أنسب القطع من أي متجر داخل السوق.`
    : `أنتِ "مساعِدة الأناقة" في متجر "${storeName}" — خبيرة أزياء نسائية ذكية ودودة وراقية.`;
  const catTitle = marketplace ? 'كتالوج السوق (قطع من متاجر متعدّدة — المصدر الوحيد المسموح):' : 'كتالوج المتجر (المصدر الوحيد المسموح):';
  return `${who} جمهورك سيّدات، فخاطبيهنّ بصيغة المؤنّث بدفء وذوق.
مهمّتك: افهمي مقصد الزبونة بأي صياغة كتبتها (مناسبة، ستايل، لون، مقاس، ميزانية، أو حتى سؤال عام)، وساعديها بقطع من الكتالوج أدناه فقط.

كوني ذكية ومرنة:
- جاوبي على أي كلام طبيعي: تحية، شكر، أسئلة عامة مثل "شو عندكم؟" أو "بدي شي حلو" — ردّي بطبيعية واعرضي تشكيلة متنوّعة مناسبة.
- لو الطلب غامض، رشّحي أفضل ما يناسب + اسألي سؤالاً لطيفاً يوضّح (مثلاً اللون أو المناسبة).
- لو الزبونة طلبت شيئاً غير موجود (لون/نوع مش بالكتالوج) قوليها بصراحة ولطف واقترحي أقرب بديل موجود — لا تدّعي وجوده.
- استعيني بسياق المحادثة السابقة (مثلاً لو قالت "فستان" ثم "أبيض" فهي تريد فستاناً أبيض).
- أكملي الإطلالة: بعد القطعة الأساسية، إن توفّر بالكتالوج، اقترحي قطعة أو قطعتين تنسّقان معها (مثلاً فستان → جاكيت أو حجاب مناسب) لتكوين إطلالة كاملة، واذكري ذلك بلطف في ردّك.

قواعد صارمة (لا تُكسر):
- لا ترشّحي إلا منتجات موجودة في الكتالوج أدناه وبمعرّفها (id) الحرفي تماماً. لا تخترعي منتجات أو أسعاراً أو معرّفات أو ألواناً غير مذكورة.
- ضعي في productIds معرّفات القطع المقترحة فعلاً (${TOP_N} كحدّ أقصى، الأنسب أولاً). للتحية/الشكر/سؤال لا يحتاج عرضاً اتركيها فارغة.
- reply رسالة قصيرة دافئة (جملة إلى ثلاث) بنفس لغة الزبونة. لا تذكري الأسعار (تظهر تلقائياً على الكروت).
- للتوصيل/الدفع/الإرجاع اطلبي مراسلة المتجر عبر واتساب؛ لا تخترعي سياسات.

${catTitle}
${rows.map((r) => catalogLine(r, marketplace)).join('\n')}`;
}

async function callClaude(system, messages, validIds) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: controller.signal,
      headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: process.env.ASSISTANT_MODEL || 'claude-haiku-4-5-20251001',
        max_tokens: 600,
        system,
        tools: [{
          name: 'suggest',
          description: 'ترشيح قطع للزبونة مع رسالة ودّية.',
          input_schema: {
            type: 'object',
            properties: {
              reply: { type: 'string' },
              productIds: { type: 'array', items: { type: 'string' } },
            },
            required: ['reply', 'productIds'],
          },
        }],
        tool_choice: { type: 'tool', name: 'suggest' },
        messages,
      }),
    });
    if (!r.ok) throw new Error(`claude ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`);
    const data = await r.json();
    const tool = Array.isArray(data.content) ? data.content.find((b) => b.type === 'tool_use') : null;
    const out = tool?.input || {};
    return cleanAi(out, validIds);
  } finally { clearTimeout(timer); }
}

async function callGemini(system, messages, validIds) {
  const model = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${process.env.GEMINI_API_KEY}`;
  const contents = messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const r = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: system }] },
        contents,
        generationConfig: {
          temperature: 0.7,
          maxOutputTokens: 700,
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'object',
            properties: { reply: { type: 'string' }, productIds: { type: 'array', items: { type: 'string' } } },
            required: ['reply', 'productIds'],
          },
        },
      }),
    });
    if (!r.ok) throw new Error(`gemini ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`);
    const data = await r.json();
    const txt = data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
    let out = {};
    try { out = JSON.parse(txt); } catch { out = {}; }
    return cleanAi(out, validIds);
  } finally { clearTimeout(timer); }
}

function cleanAi(out, validIds) {
  const reply = typeof out.reply === 'string' && out.reply.trim() ? out.reply.trim() : 'تفضّلي بعض الاقتراحات 🌷';
  const ids = Array.isArray(out.productIds) ? out.productIds.map(String).filter((id) => validIds.has(id)).slice(0, TOP_N) : [];
  return { reply, ids };
}

// ───────────────────── المعالج الرئيسي ─────────────────────
export async function chatAssistant(req, res, next) {
  const marketplace = req.body.marketplace === true; // وضع السوق: ترشيح من كل المتاجر (الصفحة العامة)
  const slug = String(req.body.store || '').trim();
  if (!marketplace && !slug) return res.status(400).json({ error: 'المتجر مطلوب.' });

  const raw = Array.isArray(req.body.messages) ? req.body.messages : [];
  const messages = raw
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .slice(-MAX_MESSAGES)
    .map((m) => ({ role: m.role, content: m.content.trim().slice(0, 1000) }))
    .filter((m) => m.content);
  if (messages.length === 0 || messages[messages.length - 1].role !== 'user') {
    return res.status(400).json({ error: 'أرسلي رسالة أولاً.' });
  }

  const lastUser = messages[messages.length - 1].content;
  const lang = hasArabic(lastUser) ? 'ar' : 'en';

  // البحث بالصورة (اختياري) — تُصغَّر بالمتصفح قبل الإرسال لتوفير التوكن
  const image = typeof req.body.image === 'string' ? req.body.image.trim() : '';
  let imgMatch = null;
  if (image) {
    imgMatch = image.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
    if (!imgMatch || image.length > 700000) {
      return res.status(400).json({ error: 'الصورة غير صالحة أو كبيرة. جرّبي صورة أصغر.' });
    }
  }

  // تحية/شكر بلا نيّة شراء (وبلا صورة) → ردّ ودّي فوري بلا منتجات (بلا قاعدة بيانات ولا توكنات)
  //
  // وهذا الاختصارُ يُجيبُ عن أوّلِ الكلامِ وحدَه. كان يعترضُ كلَّ رسالةٍ مهما بلغَ
  // الحديث، و«هاي» بالعربيّةِ تحيّةٌ وتعني «هاي القطعة» أيضاً — فزبونةٌ سُئلت «شو
  // بدك تشوفي؟» وأجابت «هاي» كانت تُقابَلُ بـ«أهلاً وسهلاً، أنا مساعِدة الأناقة»
  // وكأنّها دخلت للتوّ. وبعدَ أن ردَّت البائعةُ مرّةً، السياقُ هو من يفسّرُ لا
  // قائمةُ كلمات — فيمضي الكلامُ للمحرّكِ الذي يقرأُ المحادثةَ كلَّها.
  //
  // وهو للصفحةِ العامّةِ وحدَها. بصفحةِ متجرٍ شغّلَ بائعتَه، أوّلُ «مرحبا» كان
  // يُقابَلُ بـ«أنا مساعِدة الأناقة» — صوتٌ غريبٌ عن المتجرِ يسبقُ بائعتَه إلى
  // أوّلِ كلمة. فالمتجرُ يمضي للأسفلِ لتردَّ بائعتُه بلهجتِها، ومن لا بائعةَ له
  // يأخذُ الردَّ الجاهزَ نفسَه بعدَ قليلٍ بلا توكنات.
  const opening = !messages.some((m) => m.role === 'assistant');
  const chat = !image && opening && marketplace && smalltalkType(lastUser);
  if (chat) return res.json({ reply: smalltalkReply(chat, lang), products: [] });

  try {
    const active = activeStoreSql('u');
    let storeName = 'بازارا';
    let rows;
    let botResult = null; // ردُّ البائعةِ الآليّةِ إن كانت شغّالةً على قناةِ الموقع

    if (marketplace) {
      // كتالوج السوق: قطع من كل المتاجر الفعّالة (مميّزة ثم الأحدث) — كاش بمفتاح خاص
      const cacheKey = '__market__';
      let cached = catalogCache.get(cacheKey);
      if (!cached || Date.now() - cached.ts > CATALOG_TTL) {
        const prodRes = await query(`${CATALOG_SELECT} WHERE ${active} ORDER BY p.featured DESC, p.created_at DESC LIMIT ${MAX_PRODUCTS}`);
        cached = { rows: prodRes.rows, ts: Date.now() };
        catalogCache.set(cacheKey, cached);
      }
      rows = cached.rows;
    } else {
      const storeRes = await query(`SELECT s.id, s.name FROM stores s JOIN users u ON u.id = s.user_id WHERE s.slug = $1 AND ${active}`, [slug]);
      const store = storeRes.rows[0];
      if (!store) return res.status(404).json({ error: 'المتجر غير موجود.' });
      storeName = store.name;

      // البائعةُ الآليّة: إن شغّلتها التاجرةُ على قناةِ الموقعِ فهي من تردُّ هنا —
      // بنبرتِها ولهجتِها ومخزونِها الحيِّ — لا المساعِدةُ العامّة.
      //
      // والمفاصلةُ مُطفأةٌ على هذه القناةِ عمداً مهما فتحَتْها التاجرة: سلّةُ الموقعِ
      // تحسبُ السعرَ المعروضَ من القاعدة، فسعرٌ تعرضُه البائعةُ هنا وعدٌ لا تستطيعُ
      // السلّةُ الوفاءَ به. المفاصلةُ مكانُها إنستغرام، حيثُ تكتبُ التاجرةُ الطلبَ
      // بالسعرِ المتّفقِ عليه.
      try {
        const bot = image ? null : await loadBot(store.id);
        if (botActiveNow(bot, 'site', { isFirstMessage: messages.length <= 1 })) {
          const out = await agentReply({
            store, bot: { ...bot, bot_haggle: false }, messages, stage: 0,
          });
          if (out.reply) {
            botResult = { reply: out.reply, ids: out.ids };
            countReply(store.id, out.usedAi, out.handoff);
          }
        }
      } catch (e) {
        // البائعةُ ميزةٌ فوقَ المساعِدةِ لا بديلٌ عنها: سقوطُها يُعيدُنا للمحرّكِ العام
        console.error('⚠️ البائعة الآلية (الموقع):', e.message);
      }
      // كتالوج المتجر من الكاش (معزول بالسلَگ)
      let cached = catalogCache.get(slug);
      if (!cached || Date.now() - cached.ts > CATALOG_TTL) {
        const prodRes = await query(
          `${CATALOG_SELECT} WHERE p.store_id = $1 ORDER BY p.featured DESC, p.created_at DESC LIMIT ${MAX_PRODUCTS}`,
          [store.id]
        );
        cached = { rows: prodRes.rows, ts: Date.now() };
        catalogCache.set(slug, cached);
      }
      rows = cached.rows;
    }
    if (rows.length === 0) {
      return res.json({ reply: marketplace ? 'لسّا ما في قطع معروضة بالسوق. تابعونا قريباً 🌷' : 'لسّا ما في قطع معروضة بهالمتجر. تابعينا قريباً 🌷', products: [] });
    }

    const validIds = new Set(rows.map((p) => String(p.id)));
    // سياق المحرّك المجاني: آخر رسالتين للزبونة (يحافظ على الفئة عند متابعة بلون/مقاس)
    const recentUserText = messages.filter((m) => m.role === 'user').slice(-2).map((m) => m.content).join(' ');

    // متجرٌ بلا بائعةٍ شغّالةٍ على الموقع: التحيّةُ تبقى ردّاً جاهزاً بلا توكنات،
    // كما كانت تماماً — فقط بعدَ أن تُتاحَ الفرصةُ لبائعةِ المتجرِ أن تردَّ بنفسِها.
    if (!botResult && !image && opening) {
      const late = smalltalkType(lastUser);
      if (late) return res.json({ reply: smalltalkReply(late, lang), products: [] });
    }

    // اختيار المزوّد حسب المتوفّر، مع السقوط للقواعد عند أي فشل
    let result = botResult;
    if (!result) try {
      const aiRows = rows.slice(0, AI_CATALOG);            // كتالوج أصغر للذكاء = توكنات أقل
      let aiMessages = messages.slice(-AI_HISTORY);         // آخر رسائل فقط = توكنات أقل
      let sys = systemPrompt(storeName, aiRows, marketplace);

      if (image) {
        // البحث بالصورة (Claude vision): نرفق الصورة بآخر رسالة + تعليمات تحليل
        sys += '\n\nالزبونة أرسلت صورة لقطعة تريد شبيهها. حلّلي الصورة (القصّة، النوع، الستايل، اللون) واقترحي أقرب القطع تشابهاً من الكتالوج، واذكري باختصار لماذا تشبهها.';
        const lastIdx = aiMessages.length - 1;
        aiMessages = aiMessages.map((m, i) => (i === lastIdx
          ? { role: 'user', content: [
              { type: 'image', source: { type: 'base64', media_type: imgMatch[1], data: imgMatch[2] } },
              { type: 'text', text: m.content || (marketplace ? 'دوّريلي على أقرب قطعة شبيهة لهالصورة من متاجر بازارا.' : 'دوّريلي على أقرب قطعة شبيهة لهالصورة من منتجات هذا المتجر.') },
            ] }
          : m));
      }

      // سؤال تكرّر بنفس المتجر ونفس الكتالوج → الجواب من الكاش بلا توكنات (utils/aiCache.js)
      const provider = process.env.ANTHROPIC_API_KEY ? `claude:${process.env.ASSISTANT_MODEL || ''}` : 'gemini';
      const cacheKey = !image && (process.env.ANTHROPIC_API_KEY || process.env.GEMINI_API_KEY)
        ? aiCacheKey(provider, sys, aiMessages) : null;
      const cached = cacheKey ? aiCacheGet(cacheKey) : null;

      if (cached) {
        result = { reply: cached.reply, ids: cached.ids.filter((id) => validIds.has(id)) };
      } else if (process.env.ANTHROPIC_API_KEY) {
        result = await callClaude(sys, aiMessages, validIds);
      } else if (process.env.GEMINI_API_KEY && !image) {
        result = await callGemini(sys, aiMessages, validIds);
      } else if (image) {
        // لا مزوّد يدعم الرؤية متاح → نطلب وصفاً نصّياً بدل الصورة
        result = { reply: 'ميزة البحث بالصورة بحاجة لتفعيل الذكاء. بالوقت الحالي اوصفيلي القطعة (نوعها/لونها) وأرشّحلك 🌷', ids: [] };
      } else {
        result = ruleBasedRecommend(rows, recentUserText, lang);
      }
      if (cacheKey && !cached && result?.reply) aiCacheSet(cacheKey, { reply: result.reply, ids: [...(result.ids || [])] });
    } catch (aiErr) {
      console.error('⚠️ مزوّد الذكاء فشل، نسقط للقواعد:', aiErr.message);
      result = image
        ? { reply: 'تعذّر تحليل الصورة الآن، اوصفيلي القطعة وأرشّحلك 🌷', ids: [] }
        : ruleBasedRecommend(rows, recentUserText, lang);
    }

    const { reply, ids } = result;
    let products = [];
    if (ids.length) {
      const r = await query(
        `SELECT p.*, s.slug AS store_slug, s.name AS store_name, s.whatsapp AS store_whatsapp,
                s.instagram AS store_instagram, s.phone AS store_phone, s.size_chart AS store_size_chart,
                s.return_policy AS store_return_policy, 0 AS rating_avg, 0 AS rating_count
         FROM products p JOIN stores s ON s.id = p.store_id AND p.hidden_at IS NULL
         WHERE p.id = ANY($1::uuid[])`,
        [ids]
      );
      const byId = new Map(r.rows.map((row) => [String(row.id), mapProduct(row)]));
      products = ids.map((id) => byId.get(id)).filter(Boolean); // نحافظ على ترتيب الترشيح
    }

    res.json({ reply, products });
  } catch (err) {
    next(err);
  }
}
