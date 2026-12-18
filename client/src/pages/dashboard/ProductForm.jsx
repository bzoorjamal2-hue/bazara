import { useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import useDraft, { clearDraft } from '../../hooks/useDraft.js';
import api, { getErrorMessage } from '../../api/client.js';
import { useAuth } from '../../context/AuthContext.jsx';
import ImageInput from '../../components/ImageInput.jsx';
import VideoInput from '../../components/VideoInput.jsx';
import Select from '../../components/Select.jsx';
import { usePlatformCatKeys, platformCatName, storeOnlyCats, catDept } from '../../utils/platformCategories.js';
import { DEPARTMENTS, normDept, storeDepts } from '../../utils/departments.js';
import { DeptThumb } from '../../components/DeptTabs.jsx';
import useScrollLock from '../../hooks/useScrollLock.js';
import { XIcon, ClockIcon, PaletteIcon, CameraIcon, StarIcon, EditIcon, TagIcon, CashIcon, TrashIcon } from '../../components/icons.jsx';
import { Field, DateInput, Tip } from '../../components/FormField.jsx';
import { sizesForDept, sizeLabel } from '../../utils/sizes.js';
import { colorToCss, COLOR_SUGGESTIONS } from '../../utils/colorDot.js';
import { cldVideoPoster } from '../../utils/cloudinary.js';

// فئات المنصّة من مصدرها الموحّد لا مكتوبةً هنا: كانت السبع مكرّرةً بهذا الملف،
// فالفئة التي يضيفها المدير لا تظهر بقائمة اختيار الفئة عند إضافة منتج — تبقى
// معروضةً بالواجهة وفارغةً للأبد لأن لا أحد يستطيع إسناد منتجٍ إليها.
const EMPTY = {
  name: '', price: '', cost: '', oldPrice: '', description: '', size: '', color: '',
  category: 'abaya', imageUrl: '', images: [], videoUrl: '', stock: '', featured: false, sizeStock: {}, colorStock: {}, colorImages: {}, saleEndsAt: '',
};

// تحويل ISO إلى صيغة خانة التاريخ المحلّية (YYYY-MM-DD)
function toDateInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d)) return '';
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

// قسم معنون داخل النموذج — يجمع الحقول المتشابهة بإطار واحد مرتب بدل رصّها المتتالي
function Section({ icon, title, children }) {
  return (
    <section className="rounded-2xl border border-gold-400/15 bg-black/[0.05] p-4">
      <h3 className="mb-3 flex items-center gap-2 border-b border-gold-400/10 pb-2.5 text-sm font-bold text-gold-100">{icon}{title}</h3>
      <div className="space-y-4">{children}</div>
    </section>
  );
}

export default function ProductForm({ initial, onClose, onSaved }) {
  const { t, i18n } = useTranslation();
  const platformKeys = usePlatformCatKeys();
  const { store } = useAuth();
  const isEdit = Boolean(initial?.id);
  // خيارات الفئة: فئات المنصّة (المدمجة + ما يضيفه المدير) ثم فئات المتجر الخاصّة،
  // كلٌّ بقسمها. القائمة تعرض قسماً واحداً: التاجرة تختار «أحذية» أوّلاً ثمّ فئتها.
  const storeCustom = store?.customCategories || [];
  const allCats = [
    // فئات التاجرة أوّلاً — هي متجرها بأسمائها — ثمّ فئات المنصّة الثابتة
    ...storeOnlyCats(storeCustom, platformKeys).map((cc) => ({ value: cc.key, label: cc.name, dept: normDept(cc.dept) })),
    ...platformKeys.map((c) => ({ value: c, label: platformCatName(c, t, i18n.language), dept: catDept(c, storeCustom) })),
  ];
  const firstCatOf = (d) => allCats.find((c) => c.dept === d)?.value || EMPTY.category;
  // الأقسام التي فعّلتها التاجرة من إعدادات المتجر — متجر أحذية لا يرى «ملابس»
  const enabled = storeDepts(store);
  // منتجٌ جديد يبدأ بقسم آخر منتجٍ أضافته: متجر الأحذية لا يختار «أحذية» بكلّ مرّة
  const lastDept = (() => {
    let d = 'clothing';
    try { d = normDept(localStorage.getItem('bz_pf_dept')); } catch { /* تجاهل */ }
    return enabled.includes(d) ? d : enabled[0];
  })();
  const [form, setForm] = useState(
    initial
      ? {
          ...EMPTY,
          ...initial,
          price: String(initial.price ?? ''),
          cost: initial.cost != null ? String(initial.cost) : '',
          oldPrice: initial.oldPrice != null ? String(initial.oldPrice) : '',
          stock: initial.stock != null ? String(initial.stock) : '',
          images: initial.images || [],
          sizeStock: initial.sizeStock && typeof initial.sizeStock === 'object' ? initial.sizeStock : {},
          colorStock: initial.colorStock && typeof initial.colorStock === 'object' ? initial.colorStock : {},
          colorImages: initial.colorImages && typeof initial.colorImages === 'object' ? initial.colorImages : {},
          saleEndsAt: toDateInput(initial.saleEndsAt),
        }
      : { ...EMPTY, category: firstCatOf(lastDept) }
  );
  // القسم مشتقٌّ من الفئة لا حالةٌ مستقلّة: مسودّةٌ مستعادةٌ أو فئةٌ مختارة تحمله معها
  const dept = catDept(form.category, storeCustom);
  const categoryOptions = allCats.filter((c) => c.dept === dept);
  // منتجٌ قائم بقسمٍ أُطفئ لاحقاً يبقى قسمه ظاهراً عند تعديله
  const shownDepts = DEPARTMENTS.filter((d) => enabled.includes(d) || d === dept);
  const deptSizes = sizesForDept(dept);
  // تبديل القسم: أوّل فئةٍ فيه، وتُسقَط النمر التي لا تخصّه (٤٤ فستانٍ ليست ٤٤ حذاء)
  const pickDept = (d) => {
    if (d === dept) return;
    try { localStorage.setItem('bz_pf_dept', d); } catch { /* تجاهل */ }
    const keep = new Set(sizesForDept(d));
    setForm((f) => {
      const colorStock = {};
      for (const [c, sizes] of Object.entries(f.colorStock || {})) {
        colorStock[c] = Object.fromEntries(Object.entries(sizes || {}).filter(([s]) => keep.has(s)));
      }
      return { ...f, category: firstCatOf(d), colorStock };
    });
  };
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // مسودّة المنتج: يكتب نصف البيانات، يخرج ليتأكّد من شي، فيرجع ويلاقيها كما تركها.
  // المفتاح بهويّة المنتج كي لا تُسكب مسودّة «منتج جديد» على تعديل منتج قائم.
  const draftKey = `product:${initial?.id || 'new'}`;
  useDraft(draftKey, form, (draft) => setForm((cur) => ({ ...cur, ...draft })));
  const [colorInput, setColorInput] = useState('');
  // «منتجٌ من صورة»: الذكاءُ يقترحُ الاسمَ والوصفَ والفئةَ من الصورةِ الرئيسيّة.
  // يعبّئُ الفارغَ ويستبدلُ ما اقترحَه هو سابقاً، ولا يمسُّ ما كتبَته التاجرةُ بيدِها.
  const [ai, setAi] = useState({ busy: false, colors: [], note: '', err: '' });
  const aiFill = async () => {
    // الصورةُ الرئيسيّةُ أوّلاً، وإلّا لقطةُ الفيديو — كثيرٌ من التاجراتِ يرفعنَ فيديو فقط
    const src = form.imageUrl || (form.videoUrl ? cldVideoPoster(form.videoUrl, 960) : '');
    if (!src || ai.busy) return;
    setAi({ busy: true, colors: [], note: '', err: '' });
    try {
      const { data } = await api.post('/products/ai-fill', {
        imageUrl: src,
        categories: allCats.filter((c) => enabled.includes(c.dept) || c.dept === dept).map((c) => ({ value: c.value, label: c.label })),
        lang: i18n.language,
      });
      setForm((f) => ({
        ...f,
        name: !f.name.trim() || f.name === ai.lastName ? (data.name || f.name) : f.name,
        description: !f.description.trim() || f.description === ai.lastDesc ? (data.description || f.description) : f.description,
        category: data.category && allCats.some((c) => c.value === data.category) ? data.category : f.category,
      }));
      setAi({
        busy: false,
        colors: (data.colors || []).filter((c) => !form.colorStock[c]),
        note: t('dashboard.product.aiDone', 'تمّ ✨ راجعي الاسم والوصف وعدّلي إذا بدك.'),
        err: '',
        lastName: data.name,
        lastDesc: data.description,
      });
    } catch (err) {
      setAi({ busy: false, colors: [], note: '', err: getErrorMessage(err, t('errors.generic')) });
    }
  };
  useScrollLock(true); // تجميد الخلفية أثناء فتح نموذج المنتج

  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });

  // هامش القطعة = السعر − التكلفة (يظهر فور الكتابة ليوجّه التسعير)
  const margin = (() => {
    const price = parseFloat(form.price);
    const cost = parseFloat(form.cost);
    if (!Number.isFinite(price) || !Number.isFinite(cost) || cost <= 0) return null;
    const value = price - cost;
    return { value, pct: price > 0 ? Math.round((value / price) * 100) : 0 };
  })();

  // الخصم كما ستراه الزبونة. القيمة السالبة ليست خصماً بل رفعاً للسعر، وكانت
  // تُحفظ بصمت فيظهر على البطاقة سعرٌ مشطوب أقلّ من الحالي — وهو ما يفقد الثقة.
  const discount = (() => {
    const price = parseFloat(form.price);
    const old = parseFloat(form.oldPrice);
    if (!Number.isFinite(price) || !Number.isFinite(old) || old <= 0 || price <= 0) return null;
    if (old <= price) return { invalid: true };
    return { pct: Math.round(((old - price) / old) * 100), saves: old - price };
  })();

  // المخزون لكل لون ثم نمرة: { "أسود": {"38": 3}, ... }
  const colors = Object.keys(form.colorStock);

  // مجموع كميّات المتغيّرات: الرقم الذي يحكم البيع فعلاً حين تُعرَّف ألوان،
  // بينما «الكمية المتوفّرة» بالأعلى تخصّ المنتج بلا متغيّرات. عرضهما معاً
  // يمنع الظنّ أن الحقلين يتحدّثان عن الشيء نفسه.
  const variantTotal = colors.reduce(
    (sum, c) => sum + Object.values(form.colorStock[c] || {}).reduce((a, q) => a + (parseInt(q, 10) || 0), 0),
    0
  );
  const addColorVariant = (val) => {
    const v = (val || '').trim();
    if (!v || form.colorStock[v]) { setColorInput(''); return; }
    setForm({ ...form, colorStock: { ...form.colorStock, [v]: {} } });
    setColorInput('');
  };
  const removeColorVariant = (c) => {
    const colorStock = { ...form.colorStock };
    delete colorStock[c];
    const colorImages = { ...form.colorImages };
    delete colorImages[c];
    setForm({ ...form, colorStock, colorImages });
  };

  // صور كل لون (Color Swatches) — حتى 4 صور لكل لون
  const addColorImage = (c) =>
    setForm((f) => { const arr = f.colorImages?.[c] || []; return arr.length >= 4 ? f : { ...f, colorImages: { ...f.colorImages, [c]: [...arr, ''] } }; });
  const setColorImageAt = (c, idx, val) =>
    setForm((f) => { const arr = [...(f.colorImages?.[c] || [])]; arr[idx] = val; return { ...f, colorImages: { ...f.colorImages, [c]: arr } }; });
  const removeColorImage = (c, idx) =>
    setForm((f) => ({ ...f, colorImages: { ...f.colorImages, [c]: (f.colorImages?.[c] || []).filter((_, i) => i !== idx) } }));
  const toggleColorSize = (c, s) => {
    const sizes = { ...(form.colorStock[c] || {}) };
    if (s in sizes) delete sizes[s];
    else sizes[s] = '';
    setForm({ ...form, colorStock: { ...form.colorStock, [c]: sizes } });
  };
  const setColorSizeQty = (c, s, val) => {
    const sizes = { ...(form.colorStock[c] || {}) };
    sizes[s] = val === '' ? '' : Math.max(0, parseInt(val, 10) || 0);
    setForm({ ...form, colorStock: { ...form.colorStock, [c]: sizes } });
  };

  const setGalleryAt = (idx, val) => {
    const images = [...form.images];
    images[idx] = val;
    setForm({ ...form, images });
  };
  const addGallery = () => form.images.length < 5 && setForm({ ...form, images: [...form.images, ''] });
  const removeGallery = (idx) => setForm({ ...form, images: form.images.filter((_, i) => i !== idx) });

  const submit = async (e) => {
    e.preventDefault();
    setError('');
    // الكمية لكل نمرة مختارة (لون/مقاس) إجبارية — وإلا اللون لا يُحفظ
    for (const c of Object.keys(form.colorStock)) {
      const sizes = form.colorStock[c] || {};
      for (const s of Object.keys(sizes)) {
        if (sizes[s] === '' || sizes[s] == null) {
          setError(t('dashboard.product.qtyRequired'));
          return;
        }
      }
    }
    for (const s of Object.keys(form.sizeStock || {})) {
      if (form.sizeStock[s] === '' || form.sizeStock[s] == null) {
        setError(t('dashboard.product.qtyRequired'));
        return;
      }
    }
    setBusy(true);
    const payload = {
      ...form,
      price: parseFloat(form.price),
      cost: form.cost === '' ? null : parseFloat(form.cost),
      oldPrice: form.oldPrice === '' ? null : parseFloat(form.oldPrice),
      stock: form.stock === '' ? null : parseInt(form.stock, 10),
      images: form.images.filter(Boolean),
      sizeStock: form.sizeStock,
      // ينتهي العرض بنهاية اليوم المختار (23:59 محلياً)
      saleEndsAt: form.saleEndsAt ? new Date(`${form.saleEndsAt}T23:59:59`).toISOString() : null,
    };
    try {
      if (isEdit) await api.put(`/products/${initial.id}`, payload);
      else await api.post('/products', payload);
      clearDraft(draftKey); // حُفظ فعلاً
      onSaved(isEdit ? t('dashboard.product.updated') : t('dashboard.product.created'));
    } catch (err) {
      setError(getErrorMessage(err, t('errors.generic')));
    } finally {
      setBusy(false);
    }
  };

  // نرسم النافذة داخل جذر الثيم (.theme-pub) لا داخل body: يتجاوز الـstacking context الحابس
  // (فتغطّي الهيدر) مع بقاء سياق الثيم native فتضبط ألوان النهار/الليل تلقائياً بلا التفاف
  const portalTarget = (typeof document !== 'undefined' && (document.querySelector('.theme-pub') || document.body)) || null;
  if (!portalTarget) return null;
  return createPortal(
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
      <div className="glass-strong flex max-h-[92vh] w-full max-w-lg animate-fade-up flex-col overflow-hidden">
        {/* الرأس لاصق: النموذج طويل، وكانت العودة للإغلاق تتطلّب تمريراً للأعلى */}
        <div className="flex shrink-0 items-center gap-3 border-b border-gold-400/15 px-4 py-4 sm:px-6">
          <span className="dash-ico flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl">
            <TagIcon className="h-5 w-5" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="dash-stat text-lg font-bold leading-tight sm:text-xl">
              {isEdit ? t('dashboard.product.editTitle') : t('dashboard.product.newTitle')}
            </h2>
            <p className="mt-0.5 truncate text-[11px] text-stone-400">
              {isEdit ? form.name || t('dashboard.product.formHintEdit') : t('dashboard.product.formHintNew')}
            </p>
          </div>
          <button type="button" onClick={onClose} className="shrink-0 rounded-lg p-2 text-stone-400 transition hover:bg-white/5 hover:text-gold-200" aria-label={t('common.cancel')}><XIcon className="h-5 w-5" /></button>
        </div>

        <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:px-6">
        {error && <div className="rounded-xl border border-red-400/30 bg-red-500/10 px-4 py-2.5 text-sm text-red-200">{error}</div>}
          {/* ١) الصور والفيديو */}
          <Section icon={<CameraIcon className="h-4 w-4" />} title={t('dashboard.product.secMedia')}>
            <Field label={t('dashboard.product.image')} tip={t('dashboard.product.imageTip')} icon={<CameraIcon className="h-4 w-4" />} required>
              <ImageInput value={form.imageUrl} onChange={(v) => setForm({ ...form, imageUrl: v })} />
            </Field>
            <Field
              label={t('dashboard.product.gallery')}
              tip={t('dashboard.product.galleryTip')}
              optional
              hint={form.images.length ? t('dashboard.product.galleryCount', { count: form.images.length }) : ''}
            >
              <div className="space-y-3">
                {form.images.map((img, idx) => (
                  <div key={idx} className="flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <ImageInput value={img} onChange={(v) => setGalleryAt(idx, v)} />
                    </div>
                    <button type="button" onClick={() => removeGallery(idx)} className="mt-1 rounded-lg p-2 text-stone-400 hover:text-red-300"><XIcon className="h-4 w-4" /></button>
                  </div>
                ))}
                {form.images.length < 5 && (
                  <button type="button" onClick={addGallery} className="btn-ghost w-full text-sm">＋ {t('dashboard.product.addImage')}</button>
                )}
              </div>
            </Field>
            <Field label={t('dashboard.product.video')} tip={t('dashboard.product.videoTip')} optional>
              <VideoInput value={form.videoUrl} onChange={(v) => setForm({ ...form, videoUrl: v })} />
            </Field>
            {(form.imageUrl || form.videoUrl) && (
              <div className="rounded-xl border border-gold-400/25 bg-gold-400/[0.06] p-3">
                <button
                  type="button"
                  onClick={aiFill}
                  disabled={ai.busy}
                  className="btn-primary flex w-full items-center justify-center gap-2 text-sm disabled:opacity-60"
                >
                  {ai.busy ? (
                    <><span className="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden="true" /> {t('dashboard.product.aiBusy', 'عم نقرأ الصورة…')}</>
                  ) : (
                    <>✨ {t('dashboard.product.aiFill', 'عبّي التفاصيل من الصورة')}</>
                  )}
                </button>
                {!ai.note && !ai.err && !ai.busy && (
                  <p className="mt-2 text-center text-[11px] leading-relaxed text-stone-400">{t('dashboard.product.aiHint', 'الذكاء بيكتبلك الاسم والوصف وبيختار الفئة — إنتِ بتراجعي وبتحفظي.')}</p>
                )}
                {ai.note && <p className="mt-2 text-center text-xs font-bold text-emerald-300">{ai.note}</p>}
                {ai.err && <p className="mt-2 text-center text-xs text-red-300">{ai.err}</p>}
                {ai.colors.length > 0 && (
                  <div className="mt-2.5 flex flex-wrap items-center justify-center gap-1.5">
                    <span className="text-[11px] text-stone-400">{t('dashboard.product.aiColors', 'ألوان شفناها — اكبسي لإضافتها:')}</span>
                    {ai.colors.map((c) => (
                      <button
                        key={c}
                        type="button"
                        onClick={() => { addColorVariant(c); setAi((a) => ({ ...a, colors: a.colors.filter((x) => x !== c) })); }}
                        className="flex items-center gap-1 rounded-full border border-gold-400/30 px-2.5 py-1 text-[11px] font-bold text-stone-200 transition hover:bg-white/5"
                      >
                        <span className="h-3 w-3 rounded-full ring-1 ring-black/15" style={{ background: colorToCss(c) || 'transparent' }} aria-hidden="true" />
                        ＋ {c}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </Section>

          {/* ٢) المعلومات الأساسية */}
          <Section icon={<EditIcon className="h-4 w-4" />} title={t('dashboard.product.secBasic')}>
            <Field label={t('dashboard.product.name')} tip={t('dashboard.product.nameTip')} required max={80} value={form.name}>
              <input type="text" required maxLength={80} className="input" value={form.name} onChange={set('name')} />
            </Field>
            {/* القسم أوّلاً: يحدّد الفئات المعروضة تحته والنمر بقسم المخزون.
                متجرٌ بقسمٍ واحد لا يرى الاختيار أصلاً — لا شيء يُختار. */}
            {shownDepts.length > 1 && (
            <Field label={t('dashboard.product.dept')} tip={t('dashboard.product.deptTip')} required>
              <div className={`grid gap-2 ${shownDepts.length === 3 ? 'grid-cols-3' : 'grid-cols-2'}`} role="radiogroup">
                {shownDepts.map((d) => {
                  const on = d === dept;
                  return (
                    <button
                      key={d}
                      type="button"
                      role="radio"
                      aria-checked={on}
                      onClick={() => pickDept(d)}
                      className={`flex flex-col items-center gap-1.5 rounded-xl border px-2 py-3 text-xs font-bold transition ${on ? 'border-transparent' : 'border-gold-400/25 text-stone-300 hover:bg-white/5'}`}
                      // لونان صريحان للنشط كنمر المقاسات: أصناف الذهب تنقلب بنّية نهاراً
                      style={on ? { background: '#999795', color: '#1E1D1C' } : undefined}
                    >
                      <DeptThumb dept={d} className="h-11 w-11" />
                      {t(`dept.${d}`)}
                    </button>
                  );
                })}
              </div>
              {dept !== 'clothing' && (
                <p className="mt-2 text-[11px] leading-relaxed text-stone-400">{t(`dashboard.product.deptHint_${dept}`)}</p>
              )}
            </Field>
            )}
            <Field label={t('dashboard.product.category')} tip={t('dashboard.product.categoryTip')} required>
              <Select
                value={form.category}
                onChange={(v) => setForm((f) => ({ ...f, category: v }))}
                options={categoryOptions}
              />
            </Field>
            <Field label={t('dashboard.product.description')} tip={t('dashboard.product.descriptionTip')} optional max={500} value={form.description}>
              <textarea rows={3} maxLength={500} className="input resize-none" value={form.description} onChange={set('description')} />
            </Field>
          </Section>

          {/* ٣) السعر والعرض */}
          <Section icon={<TagIcon className="h-4 w-4" />} title={t('dashboard.product.secPricing')}>
            <div className="grid grid-cols-2 gap-4">
              <Field label={t('dashboard.product.price')} tip={t('dashboard.product.priceTip')} required>
                <div className="relative">
                  <input type="number" step="0.01" min="0" inputMode="decimal" required className="input pe-8" value={form.price} onChange={set('price')} />
                  <span className="pointer-events-none absolute inset-y-0 end-3 flex items-center text-xs text-stone-400">{t('common.currency')}</span>
                </div>
              </Field>
              <Field label={t('dashboard.product.oldPrice')} tip={t('dashboard.product.oldPriceTip')} optional>
                <div className="relative">
                  <input type="number" step="0.01" min="0" inputMode="decimal" className="input pe-8" value={form.oldPrice} onChange={set('oldPrice')} />
                  <span className="pointer-events-none absolute inset-y-0 end-3 flex items-center text-xs text-stone-400">{t('common.currency')}</span>
                </div>
                {discount?.invalid && (
                  <p className="mt-1.5 text-[11px] font-semibold text-amber-400">{t('dashboard.product.oldPriceTooLow')}</p>
                )}
                {discount?.pct > 0 && (
                  <p className="mt-1.5 flex flex-wrap items-center gap-1 text-[11px] font-semibold text-stone-200">
                    {/* شارة مصمتة بلونين صريحين: الأخضر الشفّاف فوق خلفية فاتحة يهبط إلى ٢.٩٦ */}
                    <span className="rounded-full px-1.5 py-0.5" style={{ background: '#047857', color: '#ffffff' }}>−{discount.pct}%</span>
                    {t('dashboard.product.discountShown', { pct: discount.pct, amount: `${t('common.currency')}${discount.saves.toFixed(2)}` })}
                  </p>
                )}
              </Field>
            </div>
            {/* سعر التكلفة — للمالكة وحدها، لا يظهر للزبون إطلاقاً. أساس حساب الربح. */}
            <Field
              label={t('dashboard.product.cost')}
              tip={t('dashboard.product.costTip')}
              optional
              icon={<CashIcon className="h-4 w-4" />}
            >
              <div className="relative">
                <input
                  type="number" step="0.01" min="0" inputMode="decimal" placeholder="0"
                  className="input pe-8" value={form.cost} onChange={set('cost')}
                />
                <span className="pointer-events-none absolute inset-y-0 end-3 flex items-center text-xs text-stone-400">{t('common.currency')}</span>
              </div>
              {/* الربح لكل قطعة يظهر فور الكتابة — رقم يوجّه التسعير قبل الحفظ.
                  النصّ بلون قويّ والنسبة بشارة مصمتة: الأخضر الشفّاف كان يهبط
                  إلى ٣.٣٧ فوق الخلفية الفاتحة، والبيع بخسارة أوضح بالأحمر المصمت. */}
              {margin != null && (
                <p className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] font-semibold text-stone-200">
                  <span
                    className="rounded-full px-1.5 py-0.5 text-cream"
                    style={{ background: margin.value >= 0 ? '#047857' : '#b91c1c' }}
                  >
                    {t('dashboard.product.marginPercent', { pct: margin.pct })}
                  </span>
                  <span>{t('dashboard.product.marginPerPiece', { amount: `${t('common.currency')}${margin.value.toFixed(2)}` })}</span>
                </p>
              )}
            </Field>

            {/* عرض بوقت محدود: عدّاد تنازلي — يظهر للزبون، وعند انتهائه يعود السعر الأصلي تلقائياً */}
            {form.oldPrice !== '' && (
              <Field
                label={t('dashboard.product.saleEndsAt')}
                tip={t('dashboard.product.saleEndsTip')}
                optional
                icon={<ClockIcon className="h-4 w-4" />}
              >
                <DateInput value={form.saleEndsAt} onChange={(v) => set('saleEndsAt')({ target: { value: v } })} />
                <p className="mt-1 text-xs text-stone-400">{t('dashboard.product.saleEndsHint')}</p>
              </Field>
            )}
          </Section>

          {/* ٤) المخزون والألوان */}
          <Section icon={<PaletteIcon className="h-4 w-4" />} title={t('dashboard.product.secInventory')}>
            <Field label={t('dashboard.product.stock')} tip={t('dashboard.product.stockTip')} optional>
              <input type="number" min="0" inputMode="numeric" className="input" value={form.stock} onChange={set('stock')} placeholder="∞" />
              <p className="mt-1 text-xs text-stone-400">{t('dashboard.product.stockHint')}</p>
            </Field>
          {/* المتغيّرات: لون → نمر → كميّات. أُعيد ترتيبها: الإضافة أولاً ثم
              البطاقات، وكل نمرة سطرٌ واحد بعدّاد بدل صفّ أزرار ثم شبكة خانات
              تكرّر أسماء النمر مرّةً ثانية. */}
          <div>
            <div className="mb-1.5 flex items-center gap-1.5 text-sm font-medium text-stone-300">
              <PaletteIcon className="h-4 w-4 shrink-0" />
              <span className="min-w-0">{t('dashboard.product.variants')}</span>
              <Tip text={t('dashboard.product.variantsTip')} />
              <span className="shrink-0 text-[10px] text-stone-400">({t('common.optional')})</span>
            </div>
            <p className="mb-2 text-xs text-stone-400">{t('dashboard.product.variantsHint')}</p>

            {/* إضافة لون — فوق البطاقات لا تحتها: هي الخطوة الأولى، وكانت
                أسفل قائمة فارغة فلا يظهر من أين يبدأ. */}
            <div className="flex gap-2">
              <div className="relative min-w-0 flex-1">
                <input
                  type="text"
                  className="input !pe-10"
                  list="bz-color-suggestions"
                  placeholder={t('dashboard.product.addColorPlaceholder')}
                  value={colorInput}
                  onChange={(e) => setColorInput(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); addColorVariant(colorInput); } }}
                />
                {colorToCss(colorInput) && (
                  <span
                    className="pointer-events-none absolute end-3 top-1/2 h-5 w-5 -translate-y-1/2 rounded-full"
                    style={{ background: colorToCss(colorInput), boxShadow: '0 0 0 1px rgba(235,235,235,0.45), inset 0 0 0 1px rgba(0,0,0,0.2)' }}
                  />
                )}
              </div>
              <button type="button" onClick={() => addColorVariant(colorInput)} className="btn-ghost shrink-0 !px-4">＋ {t('dashboard.product.addColor')}</button>
              <datalist id="bz-color-suggestions">
                {COLOR_SUGGESTIONS.map((c) => <option key={c} value={c} />)}
              </datalist>
            </div>
            {/* الاسم غير معروف؟ ننبّه قبل الحفظ بدل دائرة فاضية تفاجئه على البطاقة */}
            {colorInput.trim().length > 1 && !colorToCss(colorInput) && (
              <p className="mt-1.5 text-xs text-orange-700">{t('dashboard.product.colorUnknown')}</p>
            )}

            {colors.length === 0 ? (
              <div className="mt-3 flex flex-col items-center gap-1.5 rounded-xl border border-dashed border-gold-400/25 bg-black/15 px-4 py-6 text-center">
                <PaletteIcon className="h-7 w-7 text-gold-300" />
                <p className="text-xs text-stone-400">{t('dashboard.product.variantsEmpty')}</p>
              </div>
            ) : (
              <>
                <p className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-gold-400/20 bg-gold-400/[0.06] px-2.5 py-1.5 text-[11px] font-semibold text-stone-200">
                  <span>{t('dashboard.product.variantTotal', { count: variantTotal })}</span>
                  <span className="font-normal text-stone-400">{t('dashboard.product.variantTotalHint')}</span>
                </p>

                <div className="mt-2 space-y-3">
                  {colors.map((c) => {
                    const sizes = form.colorStock[c] || {};
                    const chosen = Object.keys(sizes);
                    const colorTotal = chosen.reduce((a, s) => a + (parseInt(sizes[s], 10) || 0), 0);
                    const missing = chosen.filter((s) => sizes[s] === '' || sizes[s] == null).length;
                    const imgs = form.colorImages?.[c] || [];
                    return (
                      <div key={c} className="overflow-hidden rounded-xl border border-gold-400/15 bg-black/20">
                        {/* رأس اللون: الدائرة والاسم ومجموع قطعه وزرّ حذف واضح */}
                        <div className="flex items-center gap-2 border-b border-gold-400/10 bg-black/15 px-3 py-2">
                          <span className="h-5 w-5 shrink-0 rounded-full" style={{ background: colorToCss(c) || 'transparent', boxShadow: '0 0 0 1px rgba(235,235,235,0.45), inset 0 0 0 1px rgba(0,0,0,0.2)' }} />
                          <span className="min-w-0 flex-1 truncate text-sm font-bold text-gold-100">{c}</span>
                          {chosen.length > 0 && (
                            <span className="shrink-0 rounded-full bg-gold-400/12 px-2 py-0.5 text-[10px] font-bold tabular-nums text-stone-200">
                              {t('dashboard.product.colorTotal', { count: colorTotal })}
                            </span>
                          )}
                          <button
                            type="button"
                            onClick={() => removeColorVariant(c)}
                            title={t('common.delete')} aria-label={`${t('common.delete')} ${c}`}
                            className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-stone-400 transition hover:bg-red-500/10 hover:text-red-300"
                          >
                            <TrashIcon className="h-4 w-4" />
                          </button>
                        </div>

                        <div className="space-y-2.5 p-3">
                          {/* اختيار النمر المتوفّرة لهذا اللون */}
                          <div>
                            <p className="mb-1.5 text-[11px] font-semibold text-stone-400">{t('dashboard.product.pickSizes')}</p>
                            <div className="flex flex-wrap gap-1.5">
                              {deptSizes.map((sz) => {
                                const on = sz in sizes;
                                return (
                                  <button
                                    type="button"
                                    key={sz}
                                    onClick={() => toggleColorSize(c, sz)}
                                    aria-pressed={on}
                                    className={`rounded-full border px-3 py-1 text-xs font-bold transition ${on ? 'border-transparent' : 'border-gold-400/25 text-stone-300 hover:bg-white/5'}`}
                                    // لونان صريحان للحالة النشطة: أصناف الذهب تنقلب
                                    // بنّية نهاراً فيصير النصّ بنّياً على بنّي
                                    style={on ? { background: '#999795', color: '#1E1D1C' } : undefined}
                                  >
                                    {sizeLabel(sz, t)}
                                  </button>
                                );
                              })}
                            </div>
                          </div>

                          {/* كميّة كل نمرة مختارة — عدّاد بأزرار بدل خانة رقم
                              صغيرة: الإدخال على الجوال بإصبع لا بلوحة مفاتيح */}
                          {chosen.length > 0 && (
                            <div className="space-y-1.5">
                              {chosen.map((sz) => {
                                const raw = sizes[sz];
                                const n = parseInt(raw, 10);
                                const empty = raw === '' || raw == null;
                                return (
                                  <div key={sz} className={`flex items-center gap-2 rounded-lg border px-2 py-1.5 ${empty ? 'border-red-400/45 bg-red-500/[0.07]' : 'border-gold-400/12 bg-black/15'}`}>
                                    <span className="w-12 shrink-0 text-xs font-bold text-gold-100">{sizeLabel(sz, t)}</span>
                                    <div className="flex flex-1 items-center justify-end gap-1.5">
                                      <button
                                        type="button"
                                        onClick={() => setColorSizeQty(c, sz, String(Math.max(0, (Number.isFinite(n) ? n : 0) - 1)))}
                                        aria-label="−"
                                        className="grid h-7 w-7 shrink-0 place-items-center rounded-lg border border-gold-400/25 text-sm font-bold text-stone-200 transition hover:bg-white/5"
                                      >
                                        −
                                      </button>
                                      <input
                                        type="number" min="0" inputMode="numeric" required
                                        className="input !w-14 !px-1 !py-1 text-center text-sm"
                                        placeholder={t('dashboard.product.qty')}
                                        value={raw ?? ''}
                                        onChange={(e) => setColorSizeQty(c, sz, e.target.value)}
                                      />
                                      <button
                                        type="button"
                                        onClick={() => setColorSizeQty(c, sz, String((Number.isFinite(n) ? n : 0) + 1))}
                                        aria-label="+"
                                        className="grid h-7 w-7 shrink-0 place-items-center rounded-lg border border-gold-400/25 text-sm font-bold text-stone-200 transition hover:bg-white/5"
                                      >
                                        +
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => toggleColorSize(c, sz)}
                                        title={t('common.delete')} aria-label={`${t('common.delete')} ${sizeLabel(sz, t)}`}
                                        className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-stone-400 transition hover:bg-red-500/10 hover:text-red-300"
                                      >
                                        <XIcon className="h-3.5 w-3.5" />
                                      </button>
                                    </div>
                                  </div>
                                );
                              })}
                              {missing > 0 && (
                                <p className="text-[11px] font-semibold text-red-300">{t('dashboard.product.qtyMissing', { count: missing })}</p>
                              )}
                            </div>
                          )}

                          {/* صور هذا اللون — تظهر للزبونة عند اختياره (Color Swatches) */}
                          <div className="rounded-lg border border-gold-400/20 bg-gold-400/[0.04] p-2.5">
                            <div className="mb-1 flex items-center justify-between gap-2">
                              <p className="flex items-center gap-1.5 text-xs font-bold text-gold-100"><CameraIcon className="h-4 w-4" /> {t('dashboard.product.colorImages')}</p>
                              {imgs.length > 0 && <span className="shrink-0 text-[10px] font-medium text-stone-400">{t('dashboard.product.colorImagesCount', { count: imgs.length })}</span>}
                            </div>
                            <p className="mb-2 text-[11px] leading-relaxed text-stone-400">{t('dashboard.product.colorImagesHint')}</p>
                            <div className="space-y-2">
                              {imgs.map((img, idx) => (
                                <div key={idx} className="flex items-start gap-2">
                                  <div className="min-w-0 flex-1"><ImageInput value={img} onChange={(v) => setColorImageAt(c, idx, v)} /></div>
                                  <button type="button" onClick={() => removeColorImage(c, idx)} className="mt-1 rounded-lg p-2 text-stone-400 transition hover:bg-red-500/10 hover:text-red-300" aria-label={t('common.delete')}><XIcon className="h-4 w-4" /></button>
                                </div>
                              ))}
                              {imgs.length < 4 && (
                                <button type="button" onClick={() => addColorImage(c)} className="btn-ghost w-full text-sm">＋ {t('dashboard.product.addColorImage')}</button>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </div>
          </Section>

          <div className="flex items-center gap-2 rounded-xl border border-gold-400/15 bg-black/20 px-4 py-3">
            <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-3">
              <input type="checkbox" checked={form.featured} onChange={(e) => setForm({ ...form, featured: e.target.checked })} className="h-5 w-5 shrink-0 accent-gold-400" />
              <span className="inline-flex min-w-0 items-center gap-1.5 text-sm text-stone-200"><StarIcon className="h-4 w-4 shrink-0 text-gold-300" /> {t('dashboard.product.featured')}</span>
            </label>
            <Tip text={t('dashboard.product.featuredTip')} />
          </div>

        </div>

        {/* الأزرار ثابتة أسفل النافذة: كانت بآخر نموذج يتجاوز ارتفاعه الشاشة
            مرّات، فيُملأ الحقل الأخير ثم يُبحث عن الحفظ بتمرير طويل */}
        <div className="flex shrink-0 gap-3 border-t border-gold-400/15 px-4 py-3 sm:px-6">
          <button type="submit" disabled={busy} className="btn-primary flex-1">
            {busy ? t('common.loading') : (isEdit ? t('common.save') : t('dashboard.product.saveNew'))}
          </button>
          <button type="button" onClick={onClose} className="btn-ghost shrink-0">{t('common.cancel')}</button>
        </div>
        </form>
      </div>
    </div>,
    portalTarget,
  );
}
