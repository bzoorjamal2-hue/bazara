import validator from 'validator';
// نموذج الاشتراك: تفعيل يدوي + دفع محلي. المدير يوافق على الطلبات.

// هل إلزام الاشتراك مفعّل؟ (افتراضياً نعم؛ اجعله false لتعطيله مؤقتاً)
export function isSubscriptionsEnabled() {
  return process.env.SUBSCRIPTIONS_ENABLED !== 'false';
}

// قائمة بريد المديرين (مفصولة بفاصلة)
export function adminEmails() {
  return (process.env.ADMIN_EMAIL || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

// إيميلُ مديرٍ محجوز: لا يُسجَّلُ به حسابٌ بكلمةِ مرور، ولا يُنقَلُ إليه حسابٌ بتغييرِ الإيميل.
// الصلاحيّةُ مربوطةٌ بالإيميل، والتسجيلُ لا يتحقّقُ من ملكيّتِه — فلو بقيَ إيميلُ مديرٍ بلا
// حساب، لصارَ مديراً كلُّ من سجّلَ به. نقارنُ بعد التطبيع (حروفٌ صغيرة، ونقاطُ جيميل)
// كي لا تمرَّ صيغةٌ أخرى لنفسِ العنوان.
export function isReservedAdminEmail(email) {
  if (!email) return false;
  const norm = (e) => validator.normalizeEmail(String(e).trim().toLowerCase()) || String(e).trim().toLowerCase();
  const want = norm(email);
  return adminEmails().some((a) => norm(a) === want);
}

export function isAdminEmail(email) {
  return Boolean(email) && adminEmails().includes(email.toLowerCase());
}

// هل اشتراك المستخدم فعّال؟ (المدير دائماً فعّال؛ وإن كان الإلزام معطّلاً فالجميع فعّال)
export function isUserActive(user) {
  if (!user) return false;
  // الإيقاف الإداريّ فوق كل شيء: أقوى من اشتراكٍ فعّال ومن تعطيل الإلزام معاً،
  // وإلا صار قرار الإيقاف بلا أثر. لا يشمل حسابات الإدارة نفسها.
  if (user.suspended_at && !isAdminEmail(user.email)) return false;
  if (!isSubscriptionsEnabled()) return true;
  if (isAdminEmail(user.email)) return true;
  const active = user.subscription_status === 'active';
  const notExpired = user.current_period_end && new Date(user.current_period_end) > new Date();
  return active && notExpired;
}

// عدد الأيام المتبقية على الانتهاء (أو null)
export function daysRemaining(user) {
  if (!user?.current_period_end) return null;
  const ms = new Date(user.current_period_end) - new Date();
  return Math.ceil(ms / (1000 * 60 * 60 * 24));
}

// تاريخ انتهاء جديد حسب الخطة، بدءاً من تاريخ مرجعي (أو الآن)
export function planPeriodEnd(plan, from = new Date()) {
  const d = new Date(from);
  if (plan === 'yearly') d.setFullYear(d.getFullYear() + 1);
  else d.setMonth(d.getMonth() + 1);
  return d;
}

// شرط SQL لإظهار متاجر المشتركين الفعّالين فقط في الصفحات العامة.
// حسابات المدير مستثناة (حسابات تحكّم، ليست للبيع — لا تظهر متاجرها للعامة).
export function activeStoreSql(userAlias = 'u') {
  const admins = adminEmails();
  const excludeAdmins = admins.length
    ? ` AND ${userAlias}.email NOT IN (${admins.map((e) => `'${e.replace(/'/g, "''")}'`).join(',')})`
    : '';
  // المتجر الموقوف إدارياً يختفي من كل الصفحات العامّة فوراً — الشرط هنا لأنّه
  // البوّابة الوحيدة التي تمرّ منها كل استعلامات العرض.
  const notSuspended = ` AND ${userAlias}.suspended_at IS NULL`;
  if (!isSubscriptionsEnabled()) return `(TRUE${notSuspended}${excludeAdmins})`;
  return `(${userAlias}.subscription_status = 'active' AND ${userAlias}.current_period_end > now()${notSuspended}${excludeAdmins})`;
}

// توليد رمز مشترك فريد بصيغة BZ-XXXXXX
export function generateSubscriberCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return `BZ-${code}`;
}
