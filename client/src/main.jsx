// الخطوط مستضافة داخل التطبيق (بدل شبكة جوجل) — الحرجة منها (تجوال/القاهرة عربي +
// Cairo/Playfair لاتيني للشعار) معرّفة يدوياً بأسماء ثابتة في index.css ومحمّلة
// preload في index.html فتظهر بأول رسمة بلا أي تبديل. الباقي هنا (نطاقات مختلفة).
import '@fontsource/tajawal/latin-400.css';
import '@fontsource/tajawal/latin-700.css';
import '@fontsource/el-messiri/arabic-600.css';
import '@fontsource/el-messiri/arabic-700.css';
import '@fontsource/el-messiri/latin-600.css';
import '@fontsource/el-messiri/latin-700.css';
import '@fontsource/inter/latin-400.css';
import '@fontsource/inter/latin-600.css';
import '@fontsource/inter/latin-700.css';
import '@fontsource/playfair-display/latin-600.css';
import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { HelmetProvider } from 'react-helmet-async';
import { ready as i18nReady } from './i18n.js';
import './index.css';
import App from './App.jsx';
import { applyPerfTier } from './utils/perfTier.js';
import { installImageFallback } from './utils/imageFallback.js';
import { purgeLegacyStorage } from './utils/legacyStorage.js';
import api from './api/client.js';
import { startOrderQueue } from './utils/orderQueue.js';
import { registerSW } from 'virtual:pwa-register';
import { startErrorReporting } from './utils/errorReport.js';

// نحدّد مستوى أداء الجهاز قبل أول رسمة — فتبدأ الحركات مضبوطة من اللحظة الأولى
// (بلا وميض تأثيرات ثقيلة ثم تخفيفها)
applyPerfTier();
// مفاتيحُ خزنٍ خلّفَتها نسخٌ سابقةٌ تُمسَحُ قبلَ أيِّ شيءٍ آخر — أهمُّها كلمةُ المرورِ
// التي كانت «تذكّرني» تحفظُها نصّاً على الجهاز.
purgeLegacyStorage();
// أيُّ صورةٍ يسقطُ مصدرُها تُستبدَلُ ببديلٍ يشبهُ التصميم، لا بأيقونةٍ مكسورة.
installImageFallback();
// طلباتٌ تعثّر حفظُها تُعاد تلقائياً حين تعود الشبكة — لا يفعل شيئاً إن كان
// الطابور فارغاً، وهو الحال دائماً تقريباً.
startOrderQueue(api);
// مراقبة الأخطاء (Sentry) — لا تعمل إلّا إذا أُضيف مفتاحها VITE_SENTRY_DSN
startErrorReporting();
import { AuthProvider } from './context/AuthContext.jsx';
import { CartProvider } from './context/CartContext.jsx';
import { WishlistProvider } from './context/WishlistContext.jsx';
import { ThemeProvider } from './context/ThemeContext.jsx';
import { NotificationsProvider } from './context/NotificationsContext.jsx';
import ErrorBoundary from './components/ErrorBoundary.jsx';
import { installPosterFallback } from './utils/cloudinary.js';

installPosterFallback();

// تسجيل الـ Service Worker مع فحص تحديث تلقائي — حتى يلتقط التطبيق المثبّت
// أحدث نسخة بعد كل نشر.
//
// بعد الإقلاع لا أثناءه: التسجيل يبدأ تخزين الملفّات مسبقاً (~٣ ميغا)، وكان
// immediate يطلقها بالمسار الحرج فتزاحم صورةَ الهيرو والخطوطَ والحزمة على
// عرضٍ محدود — أي أنّ ما يخدم الزيارة القادمة كان يؤخّر الزيارة الحالية.
//
// ومتى تُطبَّقُ النسخةُ الجديدة؟ كانت (autoUpdate) تُطبَّقُ لحظةَ جهوزِها وتُعيدُ تحميلَ
// الصفحةِ والتاجرةُ في منتصفِ طلبٍ أو محادثة — وبعد بعضِ النشراتِ تُمسَحُ الخزائنُ كلُّها
// فيُعادُ تنزيلُ كلِّ شيءٍ من الشبكة. صارت تنتظرُ لحظةً لا يراها أحد:
//   • التطبيقُ غاب عن الشاشة (خروجٌ للرئيسيّة، قفلُ الهاتف، تبديلُ تطبيق)؛
//   • أو اكتُشفت في الثواني الأولى بعد الفتح — قبل أن يبدأ الاستعمالُ فعلاً.
// وحتّى ذلك تبقى النسخةُ القديمةُ تُخدَمُ كاملةً من الجهاز، فلا قطعةَ مفقودةً ولا انهيار.
const FRESH_MS = 4000;
function startServiceWorker() {
  let pending = false;
  let applied = false;
  const apply = () => {
    if (!pending || applied) return;
    applied = true;
    updateSW(true); // يفعّلُ النسخةَ المنتظرةَ ويعيدُ التحميلَ حين تتسلّمُ الصفحة
  };
  const updateSW = registerSW({
    immediate: true,
    onNeedRefresh() {
      pending = true;
      if (document.hidden || performance.now() < FRESH_MS) apply();
    },
    onRegisteredSW(_swUrl, r) {
      if (!r) return;
      const check = () => { r.update().catch(() => {}); };
      // كان الفحص كلّ دقيقة — طلبُ شبكةٍ كلّ ٦٠ ثانية لكلّ تبويبٍ مفتوح، طوال
      // اليوم، على بيانات الجوّال. واللحظة التي تهمّ فعلاً هي العودةُ للتطبيق
      // وهي مغطّاةٌ بـvisibilitychange أدناه، فيبقى المؤقّت شبكةَ أمانٍ بعيدة.
      setInterval(check, 30 * 60 * 1000);
      document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
    },
  });
  // الغيابُ عن الشاشةِ هو لحظةُ التطبيق: لا أحدَ يرى إعادةَ التحميل
  document.addEventListener('visibilitychange', () => { if (document.hidden) apply(); });
  window.addEventListener('pagehide', apply);
}
if (document.readyState === 'complete') startServiceWorker();
else window.addEventListener('load', () => setTimeout(startServiceWorker, 1200));

// تعافٍ تلقائي من فشل تحميل أجزاء الموقع (يحدث بكاش قديم بعد تحديث) — يمنع التعليق
// على شاشة كريمية بإعادة التحميل مرة واحدة لجلب أحدث الملفات.
// لا يُسحب شيء من الصفحة: الروابط والأزرار والصور كانت تُسحب بالإصبع أو الفأرة
// (شبح العنصر يمشي مع اليد) — إحساس «صفحة ويب» لا «تطبيق». حارسٌ واحد على مستوى
// المستند يغطّي كل الصفحات وكل الحسابات (مدير · مشترك · زبونة) بلا لمس كل زرّ.
// نستثني حقول الإدخال: سحب النصّ داخلها تحريرٌ مشروع. ولا يمسّ هذا إفلات الملفات
// من الجهاز داخل حقول الصور/الفيديو (ذاك drop لا dragstart).
document.addEventListener('dragstart', (e) => {
  const el = e.target;
  if (el && el.closest && el.closest('input, textarea, [contenteditable="true"]')) return;
  e.preventDefault();
}, { capture: true });

// نتحكّم باستعادة موضع التمرير يدوياً (عبر الراوتر) بدل سلوك المتصفّح
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';

// فشلُ تحميلِ قطعةٍ (كاشٌ قديمٌ بعدَ نشرة) يعالجُه حارسٌ واحدٌ في utils/chunkReload.js
// يُنصَّبُ من App.jsx. كانت هنا نسخةٌ ثانيةٌ منه بعلمٍ مختلف، فكانت كلُّ حادثةٍ تُنتجُ
// تحميلتَين لا واحدة — وهو أحدُ أسبابِ الوميضِ بينَ شاشةِ الانتظارِ والصفحةِ الفارغة.

// ننتظر نصوص اللغة المختارة قبل أول رسمة (العربية مُضمّنة فتُحلّ فوراً)
i18nReady.finally(() => ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <ErrorBoundary>
    <HelmetProvider>
      <BrowserRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <ThemeProvider>
          <AuthProvider>
            <NotificationsProvider>
              <WishlistProvider>
                <CartProvider>
                  <App />
                </CartProvider>
              </WishlistProvider>
            </NotificationsProvider>
          </AuthProvider>
        </ThemeProvider>
      </BrowserRouter>
    </HelmetProvider>
    </ErrorBoundary>
  </React.StrictMode>
));
