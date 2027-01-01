import { useEffect, useRef, useState, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { AnimatePresence } from 'framer-motion';
import { useCart } from '../context/CartContext.jsx';
import { useWishlist } from '../context/WishlistContext.jsx';
import StarRating from './StarRating.jsx';
import Countdown from './Countdown.jsx';
import { HeartIcon, CartIcon, XIcon, StarIcon, FireIcon } from './icons.jsx';
import { cldVideoPoster, cldThumb, cldSrcSet, cldBlur, cldVideoMp4, cldVideoPreview } from '../utils/cloudinary.js';
import { sizeLabel } from '../utils/sizes.js';
import { getMySize, setMySize } from '../utils/mySize.js';
import { deptOfProduct } from '../utils/departments.js';
import { flyToCart } from '../utils/flyToCart.js';
import { productColorDots } from '../utils/colorDot.js';
import QuickViewModal from './QuickViewModal.jsx';
import { productPath } from '../utils/links.js';
import Strike from './Strike.jsx';
import useInViewOnce from '../hooks/useInViewOnce.js';


const PLACEHOLDER =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"><rect width="100%" height="100%" fill="%23F1F1F0"/><text x="50%" y="50%" fill="%23B5B1AB" font-size="48" text-anchor="middle" dy=".35em">👗</text></svg>'
  );

// priceDrop: السعر وقت حفظ القطعة بالمفضّلة — لو أعلى من الحالي نعرض شارة "نزل السعر"
// rank: رقم ترتيب تحريري (١، ٢، ٣…) لأقسام مثل "الأكثر مبيعاً" — أسلوب الاختيارات المنسّقة
export default function ProductCard({ product, index = 0, whatsapp = '', priceDrop = 0, rank = 0 }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { add, setOpen } = useCart();
  const { has, toggle } = useWishlist();
  const imgRef = useRef(null);
  const [inViewRef, inView, inViewNow] = useInViewOnce(); // دخول سينمائي عند التمرير للبطاقة
  const lastSwatchImg = useRef(''); // آخر صورة لون معروضة — تبقى أثناء تلاشي الخروج
  const [quickOpen, setQuickOpen] = useState(false);
  const [mySize] = useState(() => getMySize(deptOfProduct(product))); // نميّز مقاسها المعتاد (بقسم القطعة) بالشريط السريع
  // ظهور ناعم للصورة: هيكل لامع ريثما تُحمّل ثم تتلاشى للداخل (بلا "طفرة")
  const [imgLoaded, setImgLoaded] = useState(false);
  // صورةٌ جاهزةٌ (من ذاكرةِ المتصفّح) تظهرُ فوراً بلا تلاشٍ: العودةُ لتبويبٍ رأيتِه كانت
  // تُعيدُ تلاشيَ كلِّ صورةٍ ٧٠٠ms كأنّها تُحمَّلُ من جديد. التلاشي للصورِ الآتيةِ من الشبكة.
  const [imgInstant, setImgInstant] = useState(false);
  const mountAt = useRef(0);
  useLayoutEffect(() => {
    mountAt.current = performance.now();
    if (imgRef.current?.complete && imgRef.current.naturalWidth) { setImgInstant(true); setImgLoaded(true); }
  }, []);
  const onImgLoad = () => {
    if (performance.now() - mountAt.current < 250) setImgInstant(true);
    setImgLoaded(true);
  };
  const [hovering, setHovering] = useState(false); // كمبيوتر: معاينة فيديو عند مرور الماوس
  const [showVideo, setShowVideo] = useState(false); // جوال: ضغطة مطوّلة → فيديو بالصوت
  const [swatchColor, setSwatchColor] = useState(''); // اللون الذي تُعرض صورته على البطاقة (تمرير/لمس نقطة لون)
  const pressTimer = useRef(null);
  const hoverTimer = useRef(null); // مهلة تريّث قبل تحميل المعاينة
  const longPressed = useRef(false);

  // نظرة سريعة واحدة فقط على مستوى الصفحة كلها: فتح أي بطاقة يُغلق أي نافذة أخرى مفتوحة
  // (منتجات مكرّرة بأقسام متعددة كانت تسمح بتراكب نافذتين فوق بعض)
  const qvToken = useRef({});
  useEffect(() => {
    if (!quickOpen) return;
    window.dispatchEvent(new CustomEvent('bz:quickview', { detail: qvToken.current }));
    const closeIfOther = (e) => { if (e.detail !== qvToken.current) setQuickOpen(false); };
    window.addEventListener('bz:quickview', closeIfOther);
    return () => window.removeEventListener('bz:quickview', closeIfOther);
  }, [quickOpen]);

  const hasImage = product.imageUrl || (product.images && product.images[0]);
  const videoPoster = product.videoUrl ? cldVideoPoster(product.videoUrl) : '';
  // الفيديوُ الخامُ لا لقطتُه الجاهزة: الأدواتُ تشتقُّ منه المقاساتِ والنسخةَ
  // الضبابيّة. وتمريرُ اللقطةِ المحوّلةِ كان يُبطِلُ ذلك ويثبّتُ عرضاً واحداً لكلِّ شاشة.
  const coverRaw = hasImage || product.videoUrl || PLACEHOLDER;
  const cover = cldThumb(coverRaw, 500); // احتياط للمتصفّحات بلا دعم srcset
  const blurUrl = cldBlur(coverRaw); // undefined للصور غير المستضافة على Cloudinary
  const hasDiscount = product.oldPrice && product.oldPrice > product.price;
  const discountPct = hasDiscount ? Math.round((1 - product.price / product.oldPrice) * 100) : 0;
  const liked = has(product.id);
  const isNew = product.createdAt && Date.now() - new Date(product.createdAt).getTime() < 14 * 86400000;
  // الأكثر مبيعاً: دليل اجتماعي قوي — عتبة منخفضة تناسب متجراً ناشئاً وترتفع دلالتها مع النمو
  const isBestSeller = (product.soldCount || 0) >= 3;
  // نقاط الألوان المتوفرة (تظهر فقط عند لونين أو أكثر معروفَي الدرجة)
  const colorDots = productColorDots(product);

  // المتبقّي بالمخزون: مجموع كميات الألوان/النمر إن وُجدت، وإلا المخزون العام.
  // نعرض شارة استعجال "بقي X" عند القِلّة (٥ فأقل) — دليل ندرة يرفع التحويل.
  const remaining = (() => {
    const cs = product.colorStock && typeof product.colorStock === 'object' ? product.colorStock : null;
    if (cs && Object.keys(cs).length) {
      const vals = Object.values(cs).flatMap((sz) => Object.values(sz || {})).filter((q) => typeof q === 'number');
      return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
    }
    const ss = product.sizeStock && typeof product.sizeStock === 'object' ? product.sizeStock : null;
    if (ss && Object.keys(ss).length) {
      const vals = Object.values(ss).filter((q) => typeof q === 'number');
      return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
    }
    return typeof product.stock === 'number' ? product.stock : null;
  })();
  // نفد المخزون: صفر عام أو نفاد كل كميات الألوان/النمر (كان يفوته النفاد عبر المخزون التفصيلي)
  const outOfStock = product.stock === 0 || remaining === 0;
  const lowStock = !outOfStock && remaining != null && remaining > 0 && remaining <= 5;
  // صورة اللون (Color Swatch) إن رفعها التاجر — تبديل صورة البطاقة عند تمرير/لمس النقطة
  const colorImageOf = (name) => {
    const arr = product.colorImages && product.colorImages[name];
    return Array.isArray(arr) && arr[0] ? cldThumb(arr[0], 500) : '';
  };
  const swatchImg = swatchColor ? colorImageOf(swatchColor) : '';
  if (swatchImg) lastSwatchImg.current = swatchImg; // نحفظ آخر صورة لون لإتمام تلاشي الخروج للأصل
  const activeCover = swatchImg || cover;

  // هل للمنتج خيارات (مقاس/لون)؟ عندها نفتح النظرة السريعة لاختيارها بدل الإضافة المباشرة
  // للمنتج خيارات إن كان له مقاس/لون نصّي أو مخزون ألوان/نمر تفصيلي (النموذج الجديد) —
  // فنفتح النظرة السريعة لاختيارها بدل إضافته للسلة بلا مقاس/لون
  const hasOptions = Boolean(
    (product.size && product.size.trim()) ||
    (product.color && product.color.trim()) ||
    (product.colorStock && typeof product.colorStock === 'object' && Object.keys(product.colorStock).length) ||
    (product.sizeStock && typeof product.sizeStock === 'object' && Object.keys(product.sizeStock).length)
  );

  // ─── اختيار سريع للمقاس من البطاقة (أسلوب Zara/ASOS) ───
  // شرط أساسي: المنتج بلا ألوان. مع وجود ألوان لا يكفي المقاس وحده لتحديد القطعة،
  // فتبقى النظرة السريعة هي الطريق. نستبعد النمر المنتهية فلا تُعرض نمرة لا تُطلب.
  const sizeStockMap = product.sizeStock && typeof product.sizeStock === 'object' ? product.sizeStock : {};
  const noColors = colorDots.length === 0
    && !(product.color && product.color.trim())
    && !(product.colorStock && Object.keys(product.colorStock).length);
  const quickSizes = !outOfStock && noColors
    ? String(product.size || '').split(/[,،/|]/).map((s) => s.trim()).filter(Boolean).filter((s) => sizeStockMap[s] !== 0)
      // مقاسها المعتاد أولاً — كي لا يقع خارج الخمسة المعروضة فتظنّه غير متوفّر
      .sort((a, b) => (a === mySize ? -1 : 0) - (b === mySize ? -1 : 0))
    : [];

  const addSize = (e, s) => {
    e.preventDefault();
    e.stopPropagation();
    flyToCart(imgRef.current, activeCover);
    setMySize(s, deptOfProduct(product)); // نتذكّره كبقية أماكن الاختيار (صفحة المنتج/النظرة السريعة/الريلز)
    add({ ...product, whatsapp, size: s, color: '' });
    setOpen(true);
  };

  const onAdd = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (outOfStock) return;
    if (hasOptions) { setQuickOpen(true); return; } // اختيار المقاس/اللون أولاً
    flyToCart(imgRef.current, activeCover); // طيران صورة المنتج إلى السلة
    add({ ...product, whatsapp });
    setOpen(true); // يفتح السلة فوراً (إحساس "اشترِ الآن")
  };
  const onLike = (e) => {
    e.preventDefault();
    e.stopPropagation();
    toggle(product);
  };
  const onQuickView = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setQuickOpen(true);
  };

  // ضغطة مطوّلة على الجوال (≈0.45s) → تشغيل الفيديو بالصوت دون مغادرة الصفحة
  const startPress = () => {
    if (!product.videoUrl) return;
    longPressed.current = false;
    clearTimeout(pressTimer.current);
    pressTimer.current = setTimeout(() => {
      longPressed.current = true;
      setShowVideo(true);
      if (navigator.vibrate) navigator.vibrate(15);
    }, 450);
  };
  const cancelPress = () => clearTimeout(pressTimer.current);

  // معاينة الفيديو تبدأ بعد تريّث نصف ثانية فوق البطاقة، لا بمجرّد عبور المؤشّر.
  // بلا هذه المهلة كان تمرير الماوس على الشبكة أثناء التصفّح يُنزّل فيديو كلّ بطاقة
  // يعبرها المؤشّر — عشرات الميغابايتات تُهدر على مقاطع لم تُشاهَد أصلاً.
  const startHover = () => {
    if (!product.videoUrl) return;
    clearTimeout(hoverTimer.current);
    hoverTimer.current = setTimeout(() => setHovering(true), 500);
  };
  const endHover = () => { clearTimeout(hoverTimer.current); setHovering(false); };
  useEffect(() => () => { clearTimeout(hoverTimer.current); clearTimeout(pressTimer.current); }, []);
  // إن كانت ضغطة مطوّلة، نمنع الانتقال للصفحة بعد رفع الإصبع
  const onClickCapture = (e) => {
    if (longPressed.current) { e.preventDefault(); e.stopPropagation(); longPressed.current = false; }
  };
  const closeVideo = (e) => { if (e) e.stopPropagation(); setShowVideo(false); };

  // شارةٌ واحدةٌ بأولويّةٍ ثابتة — ما بعدَها يظهرُ بصفحةِ المنتج
  const badge = priceDrop > product.price
    ? { label: t('wishlist.priceDrop'), sale: true, icon: <span aria-hidden>↓</span> }
    : hasDiscount ? { label: `-${discountPct}%`, sale: true }
      : isNew ? { label: t('product.new') }
        : isBestSeller ? { label: t('product.bestSeller'), icon: <FireIcon className="h-3 w-3" /> }
          : product.featured ? { label: t('product.featured'), icon: <StarIcon className="h-3 w-3" /> }
            : null;

  return (
    <>
    <Link
      ref={inViewRef}
      to={productPath(product)}
      className={`group relative block h-full transition-[opacity,transform] duration-300 ease-out ${inView ? 'translate-y-0 opacity-100' : 'translate-y-5 opacity-0'} hover:!-translate-y-1.5 active:scale-[0.99]`}
      style={inViewNow ? { transition: 'none' } : { transitionDelay: inView ? `${(index % 5) * 30}ms` : '0ms' }}
      onMouseEnter={startHover}
      onMouseLeave={() => { endHover(); setSwatchColor(''); }}
      onTouchStart={startPress}
      onTouchEnd={cancelPress}
      onTouchMove={cancelPress}
      onClickCapture={onClickCapture}
    >
      {/* بطاقة محتواة بإطار فاخر (أسلوب المتاجر الكبرى): الصورة والمعلومات داخل بطاقة
          واحدة بحدود ذهبية خفيفة وظل ناعم — glass بيضاء نهاراً وداكنة أنيقة ليلاً */}
      {/* flex عمودي بارتفاع كامل: كل بطاقات الصف تتساوى طولاً مهما اختلف محتواها
          (نقاط ألوان/تقييم موجودة أو لا) — الشبكة تظل مصفوفة ومنسّقة */}
      <div className="bz-pcard glass flex h-full flex-col overflow-hidden !p-0">
      {/* نسخة ضبابية ضئيلة خلف الصورة حتى تجهز (blur-up) — ملامح القطعة وألوانها
          تظهر فوراً فيبدو التحميل أنعم من مربّع رمادي. نُبقي الهيكل اللامع للصور
          غير المستضافة على Cloudinary (لا نسخة ضبابية لها) */}
      <div
        className="bz-pmedia relative aspect-[3/4] shrink-0 overflow-hidden bg-cover bg-center"
        style={blurUrl && !imgLoaded ? { backgroundImage: `url("${blurUrl}")` } : undefined}
      >
        {!imgLoaded && !blurUrl && <div className="skeleton absolute inset-0" aria-hidden="true" />}
        <img
          ref={imgRef}
          src={cover}
          srcSet={cldSrcSet(coverRaw)}
          sizes="(min-width: 1024px) 25vw, (min-width: 640px) 33vw, 50vw"
          alt={product.name}
          // أوّلُ صفٍّ من البطاقاتِ هو ما تراه الزبونةُ فورَ الفتح: يُطلَبُ فوراً وبأولويّةٍ عالية،
          // لا كسولاً بنفسِ درجةِ صورِ الأقسامِ البعيدةِ تحت (على نتٍّ بطيءٍ كانت تتقاسمُ معه الخطّ)
          loading={index < 4 ? 'eager' : 'lazy'}
          fetchPriority={index < 4 ? 'high' : 'auto'}
          decoding="async"
          onLoad={onImgLoad}
          // مهم: نفرّغ srcset أيضاً — لو تُرك لبقي يتغلّب على src فلا تظهر الصورة البديلة
          onError={(e) => { e.currentTarget.srcset = ''; e.currentTarget.src = PLACEHOLDER; setImgLoaded(true); }}
          className={`h-full w-full object-cover ${imgInstant ? 'transition-transform' : 'transition-[transform,opacity]'} duration-700 ease-out group-hover:scale-105 ${outOfStock ? 'opacity-50' : imgLoaded ? 'opacity-100' : 'opacity-0'}`}
        />
        {/* طبقة صورة اللون فوق الأصلية — تلاشٍ ناعم للدخول والخروج عند تمرير/لمس نقطة لون */}
        {lastSwatchImg.current && (
          <img
            src={lastSwatchImg.current}
            alt=""
            aria-hidden="true"
            loading="lazy"
            decoding="async"
            className={`pointer-events-none absolute inset-0 h-full w-full object-cover transition-opacity duration-300 group-hover:scale-105 ${swatchImg ? 'opacity-100' : 'opacity-0'}`}
          />
        )}

        {/* رقم ترتيب تحريري بزاوية الصورة (أقسام منسّقة كـ"الأكثر مبيعاً") — رقم كبير
            بخط العرض على شريحة داكنة، لا يلتقط النقر */}
        {rank > 0 && (
          <span className="pointer-events-none absolute bottom-0 start-0 z-[3] flex h-11 w-11 items-end justify-center rounded-se-2xl bg-gradient-to-tr from-ink-950/85 to-ink-950/40 pb-1 font-display text-2xl font-extrabold leading-none text-[#BAB9B7]">
            {rank}
          </span>
        )}

        {/* عند النفاد: شريط واضح بوسط الصورة (فوق الإعتام) — لا يلتقط النقر فيبقى فتح المنتج شغّالاً */}
        {outOfStock && (
          <div className="pointer-events-none absolute inset-0 z-[4] flex items-center justify-center">
            <span className="rounded-full bg-ink-900/80 px-4 py-1.5 text-xs font-bold tracking-wide text-cream ring-1 ring-cream/20 shadow-lg">{t('product.outOfStock')}</span>
          </div>
        )}

        {/* شارات — ألوان بوتيك هادئة معتمة (بلا backdrop-blur: يسبّب تعليق تمرير على iOS مع كثرة البطاقات) */}
        {/* شارةٌ واحدةٌ لا أربع: العينُ لا تقرأُ أربعَ لافتاتٍ فوقَ بعضِها، وكلَّما
            كثُرت فقدت كلُّها معناها. الأولويّةُ للأعلى قيمةً للمشترية: هبوطُ السعرِ
            ثمّ الخصمُ ثمّ الجديدُ ثمّ الأكثرُ مبيعاً ثمّ المميّز. البقيّةُ تظهرُ
            بصفحةِ المنتجِ حيثُ للتفاصيلِ متّسع. */}
        {badge && (
          <div className="absolute start-2 top-2 z-10">
            <span className={`bz-pb ${badge.sale ? 'bz-pb-sale' : ''} flex items-center gap-0.5`}>{badge.icon}{badge.label}</span>
          </div>
        )}

        {/* مفضّلة */}
        <button
          onClick={onLike}
          className={`bz-card-ctl absolute end-2 top-2 z-10 flex h-9 w-9 items-center justify-center rounded-full active:scale-90 ${
            liked ? 'bg-red-500/90 text-white' : 'bg-black/40 text-white hover:bg-black/60'
          }`}
          aria-label={liked ? t('product.removeFromWishlist') : t('product.addToWishlist')}
          aria-pressed={liked}
          title={liked ? t('product.removeFromWishlist') : t('product.addToWishlist')}
        >
          <HeartIcon className="h-4 w-4" filled={liked} />
        </button>

        {/* نظرة سريعة — تفتح نافذة بدون مغادرة الصفحة */}
        <button
          onClick={onQuickView}
          className="bz-card-ctl absolute end-2 top-[3.25rem] z-10 hidden h-9 w-9 items-center justify-center rounded-full bg-black/40 text-white hover:bg-black/60 active:scale-90 md:flex"
          aria-label={t('product.quickView')}
          title={t('product.quickView')}
        >
          <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
            <path d="M1.5 12S5 5 12 5s10.5 7 10.5 7-3.5 7-10.5 7S1.5 12 1.5 12Z" />
            <circle cx="12" cy="12" r="3" />
          </svg>
        </button>

        {/* معاينة الفيديو عند مرور الماوس (كمبيوتر) — صامتة وناعمة */}
        {product.videoUrl && hovering && (
          <video
            src={cldVideoPreview(product.videoUrl)}
            poster={videoPoster}
            autoPlay
            muted
            loop
            playsInline
            preload="none"
            className="absolute inset-0 z-[1] h-full w-full animate-fade-in object-cover"
          />
        )}
        {/* عدّاد العرض المحدود */}
        {product.saleEndsAt && (
          <span className="absolute bottom-2 start-2 z-[3]">
            <Countdown endsAt={product.saleEndsAt} />
          </span>
        )}
        {/* علامةُ الفيديو: إشارةٌ لا لوحةُ تحكّم. كانت قرصاً أسودَ بقطرِ ٥٦ بكسلاً
            وسطَ الصورة — وأكثرُ قطعِ المتجرِ لها فيديو، فتصيرُ الشبكةُ أربعاً
            وعشرينَ دائرةً سوداءَ تُنافسُ الفساتينَ على النظر. أصغرُ وأخفُّ،
            وتكبرُ عندَ المرورِ حينَ تصيرُ مقصودة. */}
        {/* على الجوال صارت شارةً صغيرةً بالزاوية: لمسُ البطاقةِ يفتحُ القطعة، فالدائرةُ
            بالوسطِ كانت توحي بزرٍّ لا يعمل وتُغطّي وجهَ القطعة. والعينُ (نظرة سريعة)
            للكمبيوتر فقط — على الجوال تكرارٌ لزرِّ السلّة الذي يفتحُها أصلاً. */}
        {product.videoUrl && (
          <span className={`pointer-events-none absolute z-[2] flex h-6 items-center gap-1 rounded-full bg-black/45 px-2 text-[10px] font-bold text-white/95 ring-1 ring-white/25 ${rank > 0 || product.saleEndsAt ? 'start-2 top-10' : 'bottom-3 start-2.5'}`}>
            <svg viewBox="0 0 24 24" className="h-3 w-3 fill-white/95" aria-hidden="true">
              <path d="M8 5v14l11-7z" />
            </svg>
            {t('product.video', 'فيديو')}
          </span>
        )}

        {/* شريط المقاسات السريع: يظهر عند مرور المؤشّر (أجهزة اللمس مستثناة — لا مرور
            عندها، وزر السلة يفتح النظرة السريعة كما كان). ضغطة واحدة = القطعة بمقاسها
            في السلة بلا فتح أي نافذة. نترك مساحة لزر السلة (pe-14) فلا يتراكبان. */}
        {quickSizes.length > 0 && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 z-[6] hidden bg-gradient-to-t from-ink-950/85 via-ink-950/45 to-transparent pb-2.5 pe-14 ps-2.5 pt-8 opacity-0 transition-opacity duration-200 group-hover:opacity-100 md:block">
            <div className="pointer-events-auto flex flex-wrap gap-1.5">
              {/* أكثر من 5 نمر: نعرض الخمس الأولى + مؤشّراً يفتح النظرة السريعة لبقيتها،
                  بدل إخفائها بلا إشارة فتظن الزبونة أن مقاسها غير متوفّر */}
              {quickSizes.slice(0, 5).map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={(e) => addSize(e, s)}
                  title={mySize === s ? t('product.mySize') : `${t('product.addToCart')} — ${sizeLabel(s, t)}`}
                  className={`rounded-md bg-[#F9F9F8]/95 px-2 py-1 text-[11px] font-bold leading-none text-[#313130] shadow-sm transition hover:bg-[#F9F9F8] active:scale-95 ${mySize === s ? 'ring-2 ring-gold-400' : ''}`}
                >
                  {sizeLabel(s, t)}
                </button>
              ))}
              {quickSizes.length > 5 && (
                <button
                  type="button"
                  onClick={(e) => { e.preventDefault(); e.stopPropagation(); setQuickOpen(true); }}
                  title={t('product.quickView')}
                  className="rounded-md bg-[#F9F9F8]/70 px-2 py-1 text-[11px] font-bold leading-none text-[#313130] shadow-sm transition hover:bg-[#F9F9F8] active:scale-95"
                >
                  +{quickSizes.length - 5}
                </button>
              )}
            </div>
          </div>
        )}

        {/* زر سلة دائري عائم على الصورة — بنّي عميق بنص عاجي (ثابت بالوضعين) */}
        <button
          onClick={onAdd}
          disabled={outOfStock}
          className="bz-card-ctl absolute bottom-2.5 end-2.5 z-10 flex h-11 w-11 items-center justify-center rounded-full bg-wine text-cream shadow-[0_10px_22px_-8px_rgba(20,20,20,0.35)] hover:bg-wine-dark active:scale-90 disabled:cursor-not-allowed disabled:opacity-40"
          aria-label={t('product.addToCart')}
          title={t('product.addToCart')}
        >
          <CartIcon className="h-5 w-5" />
        </button>
      </div>

      {/* قسم المعلومات داخل البطاقة (اسم/سعر/تقييم/ألوان) — flex-1 يملأ الباقي فتتساوى البطاقات */}
      {/* الاسمُ أهدأُ والسعرُ أعلى: كانا بحجمٍ متقاربٍ (١٦ و١٨) فتتنازعُ العينُ
          بينهما على رفٍّ من عشرينَ بطاقة. الاسمُ يُقرأُ عند الحاجةِ والسعرُ
          يُرى بلا قراءة — فليأخذْ كلٌّ وزنَه. */}
      <div className="flex-1 px-3.5 pb-3.5 pt-3 text-start">
        <h3 title={product.name} className="bz-pname line-clamp-2 min-h-[2.7em] text-[0.9rem] font-semibold leading-[1.35] text-stone-100">{product.name}</h3>
        <div className="mt-1.5 flex items-baseline gap-2">
          <span className="bz-pprice bz-pnum text-[1.2rem] font-bold leading-none">{t('common.currency')}{product.price}</span>
          {hasDiscount && <Strike className="bz-oldprice bz-pnum text-[0.8rem]">{t('common.currency')}{product.oldPrice}</Strike>}
        </div>
        {/* استعجال الندرة — "بقي X" عند قِلّة المخزون */}
        {lowStock && (
          <p className="mt-1 inline-flex items-center gap-1 text-[11px] font-bold text-red-600">
            <FireIcon className="h-3.5 w-3.5 shrink-0" /> {t('product.lastFew', { count: remaining })}
          </p>
        )}
        {/* دليل اجتماعي: تقييم بنجمة (عدد المبيعات مُزال بطلب المالكة) */}
        {product.ratingCount > 0 && (
          <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="inline-flex items-center gap-0.5 text-[11px] font-semibold text-gold-200">
              <StarIcon className="h-3 w-3" /> {product.ratingAvg} <span className="font-normal text-stone-500">({product.ratingCount})</span>
            </span>
          </div>
        )}
        {/* نقاط الألوان المتوفرة — لمحة سريعة عن التشكيلة. عند وجود صور لون: تمرير/لمس
            النقطة يبدّل صورة البطاقة لصورة المنتج بذاك اللون (أسلوب Zara/ASOS) */}
        {colorDots.length >= 2 && (
          <div className="mt-2.5 flex items-center gap-2">
            {colorDots.slice(0, 5).map((d) => {
              const img = colorImageOf(d.name);
              const on = swatchColor === d.name;
              // لون نفدت كل نمره → نقطة باهتة (مؤشّر سريع بلا فتح المنتج)
              const cSz = product.colorStock && product.colorStock[d.name];
              const cSoldOut = cSz && typeof cSz === 'object' && Object.keys(cSz).length > 0 && Object.values(cSz).every((q) => q === 0);
              return (
                <button
                  key={d.name}
                  type="button"
                  title={cSoldOut ? `${d.name} — ${t('product.outOfStock')}` : d.name}
                  aria-label={cSoldOut ? `${d.name} — ${t('product.outOfStock')}` : d.name}
                  onMouseEnter={() => img && setSwatchColor(d.name)}
                  onClick={(e) => {
                    // نقرة النقطة تفتح المنتج وهذا اللون محدّد مسبقاً (?color=) — أسرع من فتحه ثم الاختيار
                    e.preventDefault(); e.stopPropagation();
                    navigate(productPath(product, { color: d.name }));
                  }}
                  className={`h-3.5 w-3.5 shrink-0 cursor-pointer rounded-full transition hover:scale-110 ${on ? 'bz-pick-ring-sm' : ''} ${cSoldOut ? 'opacity-30' : ''}`}
                  style={{ background: d.css, boxShadow: '0 0 0 1px rgba(255,255,255,0.5), inset 0 0 0 1px rgba(0,0,0,0.12)' }}
                />
              );
            })}
            {colorDots.length > 5 && <span className="text-[10px] font-medium text-stone-500">+{colorDots.length - 5}</span>}
          </div>
        )}
      </div>
      </div>
    </Link>

    <AnimatePresence>
      {quickOpen && (
        <QuickViewModal product={product} whatsapp={whatsapp} onClose={() => setQuickOpen(false)} />
      )}
    </AnimatePresence>

    {/* ضغطة مطوّلة (جوال) → الفيديو بالصوت في عارض ملء الشاشة */}
    {showVideo && product.videoUrl && createPortal(
      <div className="fixed inset-0 z-[95] flex items-center justify-center bg-black/85 p-4 animate-fade-in" onClick={closeVideo}>
        <button onClick={closeVideo} aria-label="close" className="absolute end-4 top-4 flex h-10 w-10 items-center justify-center rounded-full bg-white/15 text-white backdrop-blur transition hover:bg-white/25"><XIcon className="h-5 w-5" /></button>
        <video
          src={cldVideoMp4(product.videoUrl)}
          poster={videoPoster}
          autoPlay
          loop
          playsInline
          controls
          onClick={(e) => e.stopPropagation()}
          className="max-h-[85vh] w-auto max-w-full rounded-2xl shadow-2xl"
        />
      </div>,
      document.body
    )}
    </>
  );
}
