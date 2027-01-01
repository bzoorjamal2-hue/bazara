import { useEffect, useMemo, useState } from 'react';
import useSessionState from '../../hooks/useSessionState.js';
import { useTranslation } from 'react-i18next';
import api, { getErrorMessage } from '../../api/client.js';
import Spinner from '../../components/Spinner.jsx';
import Select from '../../components/Select.jsx';
import ConfirmModal from '../../components/ConfirmModal.jsx';
import { TicketIcon, EditIcon, TrashIcon, CopyIcon, CheckIcon, PlusIcon, CashIcon, ClockIcon, UsersIcon, XIcon, SearchIcon, ShareIcon } from '../../components/icons.jsx';
import { PageHead, SectionHead, Field, DateInput } from '../../components/FormField.jsx';
import { copyText } from '../../utils/links.js';
import { useAuth } from '../../context/AuthContext.jsx';
import { platformCatName } from '../../utils/platformCategories.js';
import { cldThumb, cldVideoPoster } from '../../utils/cloudinary.js';

const EMPTY = {
  code: '', type: 'percent', value: '', minTotal: '', maxUses: '', expiresAt: '', active: true,
  // إعداداتُ التحديد: على أيِّ قطع، وسقفُ الخصم، ولمن، ومتى يبدأ
  scope: 'all', scopeIds: [], maxDiscount: '', startsAt: '', perCustomer: '', firstOrderOnly: false, minItems: '', excludeSale: false,
};

const dayOf = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '');
// كوبونٌ محفوظ ← قيمُ النموذج (الأرقامُ نصوصٌ فارغةٌ حين لا حدّ)
const toForm = (c) => ({
  code: c.code, type: c.type, value: c.type === 'shipping' ? '' : String(c.value),
  minTotal: c.minTotal ? String(c.minTotal) : '', maxUses: c.maxUses != null ? String(c.maxUses) : '',
  expiresAt: dayOf(c.expiresAt), active: c.active,
  scope: c.scope || 'all', scopeIds: c.scopeIds || [], maxDiscount: c.maxDiscount != null ? String(c.maxDiscount) : '',
  startsAt: dayOf(c.startsAt), perCustomer: c.perCustomer != null ? String(c.perCustomer) : '',
  firstOrderOnly: Boolean(c.firstOrderOnly), minItems: c.minItems ? String(c.minItems) : '', excludeSale: Boolean(c.excludeSale),
});
// كوبونٌ محفوظ ← حمولةُ الحفظ كما هو (للتفعيلِ والإيقافِ بضغطة — لا يضيعُ منه شرط)
const savedPayload = (c, over = {}) => ({
  code: c.code, type: c.type, value: c.value, minTotal: c.minTotal, maxUses: c.maxUses, expiresAt: c.expiresAt, active: c.active,
  scope: c.scope, scopeIds: c.scopeIds, maxDiscount: c.maxDiscount, startsAt: c.startsAt, perCustomer: c.perCustomer,
  firstOrderOnly: c.firstOrderOnly, minItems: c.minItems, excludeSale: c.excludeSale, ...over,
});

const GROUP = 'min-w-0 space-y-3 rounded-2xl border border-gold-400/10 bg-black/10 p-3.5 sm:p-4';
const LEGEND = 'px-1.5 text-xs font-bold text-gold-200';

// سطرُ اختيارٍ بشرحٍ قصير — نفسُ شكلِ «مُفعّل»
function CheckRow({ checked, onChange, label, hint }) {
  return (
    <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-gold-400/15 bg-black/20 px-4 py-2.5">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="mt-0.5 h-5 w-5 shrink-0 accent-gold-400" />
      <span className="min-w-0 flex-1">
        <span className="block text-sm text-stone-200">{label}</span>
        {hint && <span className="mt-0.5 block text-[11px] text-stone-400">{hint}</span>}
      </span>
    </label>
  );
}

export default function CouponsManager() {
  const { t, i18n } = useTranslation();
  const [coupons, setCoupons] = useState(null);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  // ما كُتب بنموذج الكوبون والكوبون قيد التحرير يبقيان بالخروج والعودة
  const [form, setForm] = useSessionState('coupons:form', EMPTY);
  const [editId, setEditId] = useSessionState('coupons:editId', null);
  const [busy, setBusy] = useState(false);
  const [confirmDel, setConfirmDel] = useState(null);
  const [copied, setCopied] = useState('');
  // النموذجُ مطويٌّ حتّى يُطلَب: كان سبعَ مئةٍ واثنَينِ وعشرين بكسلاً فوقَ قائمةِ
  // الكوبوناتِ نفسِها، فمن تفتحُ الصفحةَ لتُعطّلَ كوبوناً أو تنسخَ كودَه تمرُّ
  // على نموذجٍ كاملٍ لا تريدُه. ويبقى مفتوحاً لمن لا كوبونَ لها بعد.
  const [formOpen, setFormOpen] = useState(false);
  const [q, setQ] = useSessionState('coupons:q', ''); // بحث بالكود
  const { store } = useAuth();
  // قطعُ المتجرِ وفئاتُه: لاختيارِ ما يشملُه الكوبون، ولتسميتِها بقائمةِ الكوبونات
  const [products, setProducts] = useState([]);
  const [pickQ, setPickQ] = useState('');
  const [stateFilter, setStateFilter] = useSessionState('coupons:state', 'all'); // all | on | off

  const load = () => api.get('/coupons').then((r) => setCoupons(r.data.coupons)).catch((e) => setError(getErrorMessage(e)));
  useEffect(() => { load(); }, []);
  useEffect(() => { api.get('/products').then((r) => setProducts(r.data.products || [])).catch(() => {}); }, []);

  const catLabel = (key) => {
    const cc = (store?.customCategories || []).find((c) => c.key === key);
    return cc?.name || platformCatName(key, t, i18n.language) || key;
  };
  const cats = useMemo(() => [...new Set(products.map((p) => p.category).filter(Boolean))], [products]);
  const productById = useMemo(() => new Map(products.map((p) => [String(p.id), p])), [products]);
  const thumbOf = (p) => (p.imageUrl ? cldThumb(p.imageUrl, 96) : p.videoUrl ? cldVideoPoster(p.videoUrl, 96) : '');
  const toggleId = (id) => setForm((f) => ({
    ...f, scopeIds: f.scopeIds.includes(id) ? f.scopeIds.filter((x) => x !== id) : [...f.scopeIds, id],
  }));

  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
  const reset = () => { setForm(EMPTY); setEditId(null); setError(''); setFormOpen(false); };
  const flash = (m) => { setMsg(m); setTimeout(() => setMsg(''), 1800); };

  const edit = (c) => {
    setEditId(c.id);
    setForm(toForm(c));
    setFormOpen(true);
    // الانتقالُ بعدَ رسمِ النموذجِ لا قبلَه: وهو مطويٌّ حتّى هذه اللحظة
    setTimeout(() => document.getElementById('coupon-form')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 0);
  };

  const submit = async (e) => {
    e.preventDefault();
    setError(''); setBusy(true);
    const payload = {
      code: form.code, type: form.type,
      value: form.type === 'shipping' ? 0 : (parseFloat(form.value) || 0),
      minTotal: form.minTotal === '' ? 0 : parseFloat(form.minTotal),
      maxUses: form.maxUses === '' ? null : parseInt(form.maxUses, 10),
      expiresAt: form.expiresAt || null,
      active: form.active,
      scope: form.scope,
      scopeIds: form.scope === 'all' ? [] : form.scopeIds,
      maxDiscount: form.type === 'percent' && form.maxDiscount !== '' ? parseFloat(form.maxDiscount) : null,
      startsAt: form.startsAt || null,
      perCustomer: form.perCustomer === '' ? null : parseInt(form.perCustomer, 10),
      firstOrderOnly: form.firstOrderOnly,
      minItems: form.minItems === '' ? 0 : parseInt(form.minItems, 10),
      excludeSale: form.excludeSale,
    };
    try {
      if (editId) await api.put(`/coupons/${editId}`, payload);
      else await api.post('/coupons', payload);
      flash(t(editId ? 'dashboard.coupons.saved' : 'dashboard.coupons.created'));
      reset();
      load();
    } catch (e2) {
      setError(getErrorMessage(e2));
    } finally {
      setBusy(false);
    }
  };

  // شروطُ الكوبونِ بكلماتٍ قصيرة — تظهرُ تحتَه بالقائمة، وتُرفَقُ بنصِّ المشاركة للزبائن
  const termsOf = (c) => {
    const cur = t('common.currency');
    const names = (c.scopeIds || []).map((id) => (c.scope === 'products' ? productById.get(String(id))?.name : catLabel(id))).filter(Boolean);
    const list = names.length > 3 ? `${names.slice(0, 3).join('، ')} +${names.length - 3}` : names.join('، ');
    return [
      c.scope === 'categories' && t('dashboard.coupons.termCats', { list }),
      c.scope === 'products' && t('dashboard.coupons.termProducts', { count: names.length, list }),
      c.excludeSale && t('dashboard.coupons.termNoSale'),
      c.type === 'percent' && c.maxDiscount > 0 && t('dashboard.coupons.termCap', { amount: `${cur}${c.maxDiscount}` }),
      c.minTotal > 0 && t('dashboard.coupons.shareMin', { amount: `${cur}${c.minTotal}` }),
      c.minItems > 0 && t('dashboard.coupons.termMinItems', { count: c.minItems }),
      c.firstOrderOnly && t('dashboard.coupons.termFirst'),
      c.perCustomer > 0 && t('dashboard.coupons.termPerCustomer', { count: c.perCustomer }),
      c.startsAt && new Date(c.startsAt) > new Date() && t('dashboard.coupons.termStarts', { date: new Date(c.startsAt).toLocaleDateString() }),
      c.expiresAt && t('dashboard.coupons.shareUntil', { date: new Date(c.expiresAt).toLocaleDateString() }),
    ].filter(Boolean);
  };
  const valueText = (c) => (c.type === 'shipping' ? t('dashboard.coupons.freeShipping')
    : c.type === 'percent' ? `${c.value}%` : `${t('common.currency')}${c.value}`);

  const toggle = async (c) => {
    setCoupons((prev) => prev.map((x) => (x.id === c.id ? { ...x, active: !x.active } : x)));
    try {
      await api.put(`/coupons/${c.id}`, savedPayload(c, { active: !c.active }));
    } catch (e) { setError(getErrorMessage(e)); load(); }
  };

  const doRemove = async () => {
    const c = confirmDel;
    if (!c) return;
    setConfirmDel(null);
    setCoupons((prev) => prev.filter((x) => x.id !== c.id));
    try { await api.delete(`/coupons/${c.id}`); } catch (e) { setError(getErrorMessage(e)); load(); }
  };

  // كما بصفحةِ الطلبات: ‏navigator.clipboard وحدَه يرفضُ داخلَ متصفّحِ إنستغرام،
  // وكان الخطأُ يُبلَعُ بصمت — فتظنُّ التاجرةُ أنّ الكودَ بحافظتِها وتلصقُ غيرَه.
  const copyCode = async (c) => {
    if (await copyText(c.code)) {
      setCopied(c.id);
      setTimeout(() => setCopied(''), 1600);
    } else {
      setError(t('common.copyFailed'));
      setTimeout(() => setError(''), 3000);
    }
  };

  // نسخ كوبون: نفتح النموذج مُعبّأً بنفس الشروط وكود جديد — لعمل كوبون مشابه بسرعة
  const duplicate = (c) => {
    setEditId(null);
    setForm({ ...toForm(c), code: `${c.code}-2`.slice(0, 20), expiresAt: '', startsAt: '', active: true });
    setFormOpen(true);
    // الانتقالُ بعدَ رسمِ النموذجِ لا قبلَه: وهو مطويٌّ حتّى هذه اللحظة
    setTimeout(() => document.getElementById('coupon-form')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 0);
  };

  // نصّ جاهز لمشاركة الكوبون مع الزبائن (واتساب/إنستغرام) بشروطه كاملة
  const shareCoupon = async (c) => {
    const text = [
      t('dashboard.coupons.shareText', { code: c.code, value: valueText(c) }),
      termsOf(c).join(' · '),
    ].filter(Boolean).join('\n');
    try {
      if (navigator.share) await navigator.share({ text });
      else if (await copyText(text)) flash(t('common.copied'));
      else { setError(t('common.copyFailed')); setTimeout(() => setError(''), 3000); }
    } catch { /* أُلغيت المشاركة */ }
  };

  if (coupons === null && !error) return <Spinner />;

  const CARD = 'dash-section glass space-y-4 p-5 sm:p-6';
  const list = coupons || [];
  // «تعديل» يفتحُ النموذجَ من القائمةِ تحتَه، وأوّلُ كوبونٍ يفتحُه من تلقائِه
  const showForm = formOpen || Boolean(editId) || list.length === 0;
  // حالة الكوبون الفعلية: موقوف يدوياً · منتهي التاريخ · نفدت استخداماته · فعّال
  const stateOf = (c) => {
    if (!c.active) return { key: 'off', label: t('dashboard.coupons.statusOff'), cls: 'bg-stone-500/20 text-stone-300' };
    if (c.expiresAt && new Date(c.expiresAt) < new Date()) return { key: 'expired', label: t('dashboard.coupons.expired'), cls: 'bg-red-500/15 text-red-300' };
    if (c.maxUses != null && c.usedCount >= c.maxUses) return { key: 'maxed', label: t('dashboard.coupons.maxed'), cls: 'bg-red-500/15 text-red-300' };
    if (c.startsAt && new Date(c.startsAt) > new Date()) return { key: 'scheduled', label: t('dashboard.coupons.scheduled'), cls: 'bg-sky-500/15 text-sky-300' };
    return { key: 'on', label: t('dashboard.coupons.statusActive'), cls: 'bg-emerald-500/15 text-emerald-400' };
  };

  // لمحة سريعة + تصفية: «موقوف» هنا تعني كل ما لا يعمل الآن (موقوف/منتهي/مستهلك)
  const stats = {
    active: list.filter((c) => stateOf(c).key === 'on').length,
    off: list.filter((c) => stateOf(c).key !== 'on').length,
    uses: list.reduce((s, c) => s + (Number(c.usedCount) || 0), 0),
  };
  const shown = list.filter((c) => {
    if (stateFilter === 'on' && stateOf(c).key !== 'on') return false;
    if (stateFilter === 'off' && stateOf(c).key === 'on') return false;
    return !q.trim() || c.code.includes(q.trim());
  });

  return (
    <div className="space-y-5">
      <PageHead icon={<TicketIcon className="h-6 w-6" />} title={t('dashboard.coupons.title')} hint={t('dashboard.coupons.hint')} />

      {msg && (
        <div className="flex items-center gap-2 rounded-xl border border-emerald-400/30 bg-emerald-500/10 px-4 py-2.5 text-sm text-emerald-400">
          <CheckIcon className="h-4 w-4 shrink-0" /> {msg}
        </div>
      )}
      {error && <div className="rounded-xl border border-red-400/30 bg-red-500/10 px-4 py-2.5 text-sm text-red-300">{error}</div>}

      {/* زرُّ فتحِ النموذجِ حين يكونُ مطويّاً — يبقى الفعلُ ظاهراً بضغطةٍ واحدة */}
      {!showForm && (
        <button
          type="button"
          onClick={() => setFormOpen(true)}
          className="btn-primary w-full !py-2.5 text-sm"
        >
          ＋ {t('dashboard.coupons.newTitle')}
        </button>
      )}

      {/* نموذج إضافة/تعديل كوبون — مطويٌّ حتّى يُطلَب متى كان لها كوبوناتٌ أصلاً */}
      <form id="coupon-form" onSubmit={submit} hidden={!showForm} className={`${CARD} scroll-mt-[calc(env(safe-area-inset-top,0px)+5rem)]`}>
        <SectionHead
          icon={editId ? <EditIcon className="h-5 w-5" /> : <PlusIcon className="h-5 w-5" />}
          title={editId ? t('dashboard.coupons.editTitle') : t('dashboard.coupons.newTitle')}
          desc={t('dashboard.coupons.formHint')}
        />

        {/* ١) الخصم نفسه */}
        <fieldset className={GROUP}>
          <legend className={LEGEND}>{t('dashboard.coupons.groupDiscount')}</legend>
          <div className="grid gap-4 sm:grid-cols-2 [&>div]:min-w-0">
            <Field label={t('dashboard.coupons.code')} tip={t('dashboard.coupons.codeTip')} max={20} value={form.code} required>
              <input
                className="input font-mono tracking-wider" required maxLength={20} placeholder="SUMMER25" dir="ltr"
                value={form.code}
                // نُخزّن الكود بحروف كبيرة بلا مسافات — الزبونة تكتبه بأي صيغة فيتطابق
                onChange={(e) => setForm({ ...form, code: e.target.value.toUpperCase().replace(/\s+/g, '') })}
              />
            </Field>

            <Field label={t('dashboard.coupons.type')} tip={t('dashboard.coupons.typeTip')}>
              <Select
                value={form.type}
                onChange={(v) => setForm((f) => ({ ...f, type: v }))}
                options={[
                  { value: 'percent', label: t('dashboard.coupons.percent') },
                  { value: 'fixed', label: t('dashboard.coupons.fixed') },
                  { value: 'shipping', label: t('dashboard.coupons.freeShipping') },
                ]}
              />
            </Field>

            {form.type !== 'shipping' && (
              <Field
                label={form.type === 'percent' ? t('dashboard.coupons.valuePercent') : t('dashboard.coupons.valueFixed')}
                tip={t('dashboard.coupons.valueTip')} required
              >
                <div className="relative">
                  <input className="input pe-8" type="number" min="0" step="0.01" required inputMode="decimal" value={form.value} onChange={set('value')} />
                  <span className="pointer-events-none absolute inset-y-0 end-3 flex items-center text-xs text-stone-400">
                    {form.type === 'percent' ? '%' : t('common.currency')}
                  </span>
                </div>
              </Field>
            )}

            {form.type === 'percent' && (
              <Field label={t('dashboard.coupons.maxDiscount')} icon={<CashIcon className="h-4 w-4" />} tip={t('dashboard.coupons.maxDiscountTip')} optional>
                <div className="relative">
                  <input className="input pe-8" type="number" min="0" step="0.01" inputMode="decimal" placeholder="∞" value={form.maxDiscount} onChange={set('maxDiscount')} />
                  <span className="pointer-events-none absolute inset-y-0 end-3 flex items-center text-xs text-stone-400">{t('common.currency')}</span>
                </div>
              </Field>
            )}
          </div>
          {form.type === 'shipping' && <p className="text-xs text-stone-400">{t('dashboard.coupons.freeShippingHint')}</p>}
        </fieldset>

        {/* ٢) على شو بينطبق */}
        <fieldset className={GROUP}>
          <legend className={LEGEND}>{t('dashboard.coupons.groupScope')}</legend>
          <div className="grid grid-cols-3 gap-1.5" role="radiogroup">
            {[['all', t('dashboard.coupons.scopeAll')], ['categories', t('dashboard.coupons.scopeCats')], ['products', t('dashboard.coupons.scopeProducts')]].map(([k, label]) => (
              <button
                key={k} type="button" role="radio" aria-checked={form.scope === k}
                onClick={() => setForm((f) => ({ ...f, scope: k, scopeIds: f.scope === k ? f.scopeIds : [] }))}
                className={`rounded-xl border px-2 py-2 text-xs font-bold transition ${form.scope === k ? 'border-[#999795] bg-[#999795] text-[#313130]' : 'border-gold-400/20 bg-black/20 text-stone-300 hover:bg-gold-400/10'}`}
              >
                {label}
              </button>
            ))}
          </div>

          {form.scope === 'categories' && (
            cats.length ? (
              <div className="flex flex-wrap gap-1.5">
                {cats.map((k) => {
                  const on = form.scopeIds.includes(k);
                  return (
                    <button
                      key={k} type="button" onClick={() => toggleId(k)} aria-pressed={on}
                      className={`inline-flex items-center gap-1 rounded-full border px-3 py-1.5 text-xs font-semibold transition ${on ? 'border-emerald-400/50 bg-emerald-500/15 text-emerald-300' : 'border-gold-400/20 bg-black/20 text-stone-300 hover:bg-gold-400/10'}`}
                    >
                      {on && <CheckIcon className="h-3.5 w-3.5" />} {catLabel(k)}
                    </button>
                  );
                })}
              </div>
            ) : <p className="text-xs text-stone-400">{t('dashboard.coupons.noCats')}</p>
          )}

          {form.scope === 'products' && (
            <div className="space-y-2">
              <div className="flex items-center gap-2 rounded-xl border border-gold-400/15 bg-black/20 px-3">
                <SearchIcon className="h-4 w-4 shrink-0 text-stone-400" />
                <input
                  className="min-w-0 flex-1 bg-transparent py-2 text-sm text-stone-100 placeholder:text-stone-500 focus:outline-none"
                  placeholder={t('dashboard.coupons.pickSearch')} value={pickQ} onChange={(e) => setPickQ(e.target.value)}
                />
                <span className="shrink-0 text-[11px] text-emerald-300">{t('dashboard.coupons.picked', { count: form.scopeIds.length })}</span>
              </div>
              <div className="max-h-72 space-y-1 overflow-y-auto overscroll-contain rounded-xl border border-gold-400/10 bg-black/15 p-1.5">
                {products
                  .filter((p) => !pickQ.trim() || `${p.name} ${catLabel(p.category)}`.toLowerCase().includes(pickQ.trim().toLowerCase()))
                  .slice(0, 200)
                  .map((p) => {
                    const id = String(p.id);
                    const on = form.scopeIds.includes(id);
                    const img = thumbOf(p);
                    return (
                      <button
                        key={id} type="button" onClick={() => toggleId(id)} aria-pressed={on}
                        className={`flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-start transition ${on ? 'bg-emerald-500/10' : 'hover:bg-gold-400/5'}`}
                      >
                        <span className={`grid h-5 w-5 shrink-0 place-items-center rounded-md border ${on ? 'border-emerald-400 bg-emerald-500 text-white' : 'border-gold-400/30'}`}>
                          {on && <CheckIcon className="h-3.5 w-3.5" />}
                        </span>
                        {img ? <img src={img} alt="" loading="lazy" className="h-9 w-9 shrink-0 rounded-md object-cover" /> : <span className="h-9 w-9 shrink-0 rounded-md bg-gold-400/10" />}
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm text-stone-100">{p.name}</span>
                          <span className="block truncate text-[11px] text-stone-400">{catLabel(p.category)} · {t('common.currency')}{p.price}</span>
                        </span>
                      </button>
                    );
                  })}
                {!products.length && <p className="p-3 text-center text-xs text-stone-400">{t('dashboard.coupons.noProducts')}</p>}
              </div>
            </div>
          )}

          <CheckRow checked={form.excludeSale} onChange={(v) => setForm({ ...form, excludeSale: v })} label={t('dashboard.coupons.excludeSale')} hint={t('dashboard.coupons.excludeSaleHint')} />
        </fieldset>

        {/* ٣) شروط السلّة */}
        <fieldset className={GROUP}>
          <legend className={LEGEND}>{t('dashboard.coupons.groupConditions')}</legend>
          <div className="grid gap-4 sm:grid-cols-2 [&>div]:min-w-0">
            <Field label={t('dashboard.coupons.minTotal')} icon={<CashIcon className="h-4 w-4" />} tip={t('dashboard.coupons.minTotalTip')} optional>
              <div className="relative">
                <input className="input pe-8" type="number" min="0" step="0.01" inputMode="decimal" placeholder="0" value={form.minTotal} onChange={set('minTotal')} />
                <span className="pointer-events-none absolute inset-y-0 end-3 flex items-center text-xs text-stone-400">{t('common.currency')}</span>
              </div>
            </Field>
            <Field label={t('dashboard.coupons.minItems')} tip={t('dashboard.coupons.minItemsTip')} optional>
              <input className="input" type="number" min="0" inputMode="numeric" placeholder="0" value={form.minItems} onChange={set('minItems')} />
            </Field>
          </div>
        </fieldset>

        {/* ٤) مين بيستعمله وكم مرّة */}
        <fieldset className={GROUP}>
          <legend className={LEGEND}>{t('dashboard.coupons.groupWho')}</legend>
          <div className="grid gap-4 sm:grid-cols-2 [&>div]:min-w-0">
            <Field label={t('dashboard.coupons.maxUses')} icon={<UsersIcon className="h-4 w-4" />} tip={t('dashboard.coupons.maxUsesTip')} optional>
              <input className="input" type="number" min="1" inputMode="numeric" placeholder="∞" value={form.maxUses} onChange={set('maxUses')} />
            </Field>
            <Field label={t('dashboard.coupons.perCustomer')} icon={<UsersIcon className="h-4 w-4" />} tip={t('dashboard.coupons.perCustomerTip')} optional>
              <input className="input" type="number" min="1" inputMode="numeric" placeholder="∞" value={form.perCustomer} onChange={set('perCustomer')} />
            </Field>
          </div>
          <CheckRow checked={form.firstOrderOnly} onChange={(v) => setForm({ ...form, firstOrderOnly: v })} label={t('dashboard.coupons.firstOrderOnly')} hint={t('dashboard.coupons.firstOrderHint')} />
        </fieldset>

        {/* ٥) المدّة */}
        <fieldset className={GROUP}>
          <legend className={LEGEND}>{t('dashboard.coupons.groupDates')}</legend>
          <div className="grid gap-4 sm:grid-cols-2 [&>div]:min-w-0">
            <Field label={t('dashboard.coupons.startsAt')} icon={<ClockIcon className="h-4 w-4" />} tip={t('dashboard.coupons.startsTip')} optional>
              <DateInput value={form.startsAt} onChange={(v) => setForm({ ...form, startsAt: v })} clearLabel={t('dashboard.coupons.clearDate')} />
            </Field>
            <Field label={t('dashboard.coupons.expiresAt')} icon={<ClockIcon className="h-4 w-4" />} tip={t('dashboard.coupons.expiresTip')} optional>
              <DateInput value={form.expiresAt} onChange={(v) => setForm({ ...form, expiresAt: v })} clearLabel={t('dashboard.coupons.clearDate')} />
            </Field>
          </div>
        </fieldset>

        <label className="flex cursor-pointer items-center gap-3 rounded-xl border border-gold-400/15 bg-black/20 px-4 py-2.5">
          <input type="checkbox" checked={form.active} onChange={(e) => setForm({ ...form, active: e.target.checked })} className="h-5 w-5 accent-gold-400" />
          <span className="min-w-0 flex-1 text-sm text-stone-200">{t('dashboard.coupons.active')}</span>
          <span className="text-[11px] text-stone-400">{t('dashboard.coupons.activeHint')}</span>
        </label>

        <div className="flex gap-2">
          <button type="submit" disabled={busy} className="btn-primary flex-1">{busy ? t('common.loading') : (editId ? t('common.save') : t('dashboard.coupons.add'))}</button>
          {editId && <button type="button" onClick={reset} className="btn-ghost">{t('common.cancel')}</button>}
        </div>
      </form>

      {/* قائمة الكوبونات */}
      <div className={CARD}>
        <SectionHead
          icon={<TicketIcon className="h-5 w-5" />}
          title={t('dashboard.coupons.listTitle')}
          desc={list.length ? t('dashboard.coupons.listCount', { count: list.length }) : t('dashboard.coupons.listHint')}
        />

        {list.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-gold-400/25 bg-black/15 p-8 text-center">
            <TicketIcon className="h-8 w-8 text-gold-300" />
            <span className="text-sm text-stone-400">{t('dashboard.coupons.empty')}</span>
          </div>
        ) : (
          <>
            {/* لمحة سريعة: كم كوبوناً يعمل الآن وكم مرّة استُخدمت كوبوناتك */}
            <div className="grid grid-cols-3 gap-2">
              {[
                { label: t('dashboard.coupons.statsActive'), value: stats.active, cls: 'text-emerald-400' },
                { label: t('dashboard.coupons.statsUses'), value: stats.uses, cls: 'text-gold-300' },
                { label: t('dashboard.coupons.statsOff'), value: stats.off, cls: 'text-stone-300' },
              ].map((s) => (
                <div key={s.label} className="rounded-2xl border border-gold-400/15 bg-black/20 p-3 text-center">
                  <p className={`font-display text-2xl font-extrabold tabular-nums ${s.cls}`}>{s.value}</p>
                  <p className="mt-0.5 text-[11px] text-stone-400">{s.label}</p>
                </div>
              ))}
            </div>

            {/* بحث + تصفية بالحالة — تظهر عند تعدّد الكوبونات */}
            {list.length > 3 && (
              <div className="space-y-2.5">
                <div className="flex items-center gap-2 rounded-xl border border-gold-400/15 bg-black/20 px-3 focus-within:border-gold-400/60 focus-within:ring-2 focus-within:ring-gold-400/25">
                  <SearchIcon className="h-4 w-4 shrink-0 text-stone-400" />
                  <input
                    className="min-w-0 flex-1 bg-transparent py-2.5 text-sm text-stone-100 placeholder:text-stone-500 focus:outline-none"
                    placeholder={t('dashboard.coupons.searchPlaceholder')}
                    value={q}
                    onChange={(e) => setQ(e.target.value.toUpperCase())}
                    dir="ltr"
                  />
                  {q && (
                    <button type="button" onClick={() => setQ('')} aria-label={t('common.cancel')} className="shrink-0 text-stone-400 transition hover:text-gold-200">
                      <XIcon className="h-4 w-4" />
                    </button>
                  )}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {[['all', t('common.all'), list.length], ['on', t('dashboard.coupons.statusActive'), stats.active], ['off', t('dashboard.coupons.statsOff'), stats.off]].map(([k, label, n]) => (
                    <button
                      key={k} type="button" onClick={() => setStateFilter(k)}
                      className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[11px] font-semibold transition ${
                        stateFilter === k ? 'border-[#999795] bg-[#999795] text-[#313130]' : 'border-gold-400/25 bg-gold-400/5 text-stone-300 hover:bg-gold-400/15 hover:text-gold-200'
                      }`}
                    >
                      {label} <span className={`rounded-full px-1.5 text-[10px] ${stateFilter === k ? 'bg-[#313130]/15' : 'bg-gold-400/10'}`}>{n}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {shown.length === 0 ? (
              <p className="rounded-2xl border border-gold-400/15 bg-black/20 py-8 text-center text-sm text-stone-400">{t('dashboard.coupons.noMatch')}</p>
            ) : (
          <div className="space-y-2.5">
            {shown.map((c) => {
              const st = stateOf(c);
              const off = st.key !== 'on';
              const pct = c.maxUses ? Math.min(100, Math.round((c.usedCount / c.maxUses) * 100)) : 0;
              return (
                <div key={c.id} className={`rounded-2xl border border-gold-400/15 bg-black/20 p-3 transition ${off ? 'opacity-70' : ''}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      {/* الكود يُنسخ بضغطة — تشاركه المالكة بالإنستغرام أو الواتساب */}
                      <button
                        type="button" onClick={() => copyCode(c)}
                        title={t('common.copyLink')} aria-label={t('common.copyLink')}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-gold-400/15 px-2.5 py-1 font-mono text-base font-bold tracking-wider text-gold-200 transition hover:bg-gold-400/25"
                        dir="ltr"
                      >
                        {c.code}
                        {copied === c.id ? <CheckIcon className="h-3.5 w-3.5" /> : <CopyIcon className="h-3.5 w-3.5 opacity-60" />}
                      </button>
                      <span className="text-sm font-bold text-stone-100">
                        {c.type === 'shipping' ? valueText(c) : `${valueText(c)} ${t('dashboard.coupons.discount')}`}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        onClick={() => toggle(c)}
                        title={t(c.active ? 'dashboard.coupons.turnOff' : 'dashboard.coupons.turnOn')}
                        className={`rounded-full px-2.5 py-1 text-[11px] font-bold transition hover:brightness-110 ${st.cls}`}
                      >
                        {st.label}
                      </button>
                      {/* لكلِّ أداةٍ اسمُها الصغيرُ تحتَ أيقونتِها كأدواتِ الطلب:
                          التلميحُ لا يظهرُ إلّا بتمريرِ الفأرة، ولا فأرةَ على
                          الجوّال — و«حذف» بينَ أربعِ أيقوناتٍ متشابهةٍ خطرٌ يُضغَط. */}
                      <button onClick={() => shareCoupon(c)} title={t('dashboard.coupons.shareCoupon')} aria-label={t('dashboard.coupons.shareCoupon')} className="bz-ordertool"><ShareIcon className="h-[17px] w-[17px]" /><span>{t('common.shareNow')}</span></button>
                      <button onClick={() => duplicate(c)} title={t('dashboard.store.duplicate')} aria-label={t('dashboard.store.duplicate')} className="bz-ordertool"><CopyIcon className="h-[17px] w-[17px]" /><span>{t('dashboard.store.duplicate')}</span></button>
                      <button onClick={() => edit(c)} title={t('common.edit')} aria-label={t('common.edit')} className="bz-ordertool"><EditIcon className="h-[17px] w-[17px]" /><span>{t('common.edit')}</span></button>
                      <button onClick={() => setConfirmDel(c)} title={t('common.delete')} aria-label={t('common.delete')} className="bz-ordertool is-danger"><TrashIcon className="h-[17px] w-[17px]" /><span>{t('common.delete')}</span></button>
                    </div>
                  </div>

                  <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className="text-stone-400">{t('dashboard.coupons.used')}: <span className="text-stone-300">{c.usedCount}{c.maxUses != null ? ` / ${c.maxUses}` : ''}</span></span>
                    {termsOf(c).map((term) => (
                      <span key={term} className="rounded-full border border-gold-400/15 bg-gold-400/5 px-2 py-0.5 text-stone-300">{term}</span>
                    ))}
                  </div>

                  {/* شريط الاستخدام — يبيّن كم بقي من الكوبون بلمحة */}
                  {c.maxUses != null && (
                    <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-gold-400/10">
                      <div
                        className={`h-full rounded-full transition-all ${pct >= 100 ? 'bg-red-400' : 'bg-gradient-to-r from-[#BAB9B7] to-[#73716E]'}`}
                        style={{ width: `${Math.max(pct, c.usedCount > 0 ? 4 : 0)}%` }}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
            )}
          </>
        )}
      </div>

      <ConfirmModal
        open={!!confirmDel}
        title={t('dashboard.coupons.deleteTitle')}
        message={confirmDel ? `${t('dashboard.coupons.deleteConfirm')}\n«${confirmDel.code}»` : ''}
        confirmLabel={t('common.delete')}
        onConfirm={doRemove}
        onCancel={() => setConfirmDel(null)}
      />
    </div>
  );
}
