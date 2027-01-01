// أرقامُ طلباتِ هذا الجهاز — مفتاحُ التتبّع.
//
// التتبّعُ صار يطلبُ رقمَ طلبٍ مع رقمِ الجوّال (الرقمُ وحدَه يُخمَّن، وكان يكشفُ عنوانَ
// أيِّ زبونة). فنحفظُ هنا كلَّ رقمِ طلبٍ يمرُّ بهذا الجهاز — عند الطلب، وعند العودة من
// البنك، وبعد كلِّ تتبّعٍ ناجح — فتفتحُ الزبونةُ «تتبّعي طلبك» وترى طلباتِها بلا كتابة.
const KEY = 'bz_refs_v1';
const MAX = 30;

export function savedRefs() {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(list) ? list.filter((r) => typeof r === 'string' && r) : [];
  } catch { return []; }
}

export function rememberRefs(...refs) {
  const add = refs.flat().map((r) => String(r || '').trim().toUpperCase()).filter(Boolean);
  if (!add.length) return;
  try {
    const next = [...new Set([...add, ...savedRefs()])].slice(0, MAX);
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch { /* التخزين ممتلئ أو محجوب */ }
}
