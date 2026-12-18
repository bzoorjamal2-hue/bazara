// مراقبة أخطاء الواجهة عبر Sentry — تصلك الأعطال من أجهزة الزبونات قبل ما يشتكوا.
// تعمل فقط إذا وُضع VITE_SENTRY_DSN بإعدادات Cloudflare Pages (Environment variables).
// بلا المتغيّر لا يُحمَّل شيء أبداً (ولا بايت زيادة على الموقع).
// ومعه: المكتبة تُحمَّل بعد ظهور الصفحة، لا قبلها، كي لا تبطّئ أوّل رسمة.
const DSN = import.meta.env.VITE_SENTRY_DSN;
let sentry = null;
const early = [];

export function reportError(err, extra) {
  if (!DSN) return;
  if (sentry) sentry.captureException(err, extra ? { extra } : undefined);
  else if (early.length < 20) early.push([err, extra]);
}

export function startErrorReporting() {
  if (!DSN || typeof window === 'undefined') return;
  const boot = () => import('@sentry/browser').then((S) => {
    S.init({
      dsn: DSN,
      environment: import.meta.env.MODE,
      tracesSampleRate: 0,
      sendDefaultPii: false,
      // ضجيج لا نملك إصلاحه: إضافات المتصفّح وانقطاع الشبكة وإلغاء التحميل
      ignoreErrors: ['ResizeObserver loop', 'Non-Error promise rejection', 'Load failed', 'Failed to fetch', 'NetworkError', 'AbortError'],
      denyUrls: [/extensions\//i, /^chrome:\/\//i, /^safari-(web-)?extension:/i],
    });
    sentry = S;
    for (const [e, x] of early.splice(0)) reportError(e, x);
  }).catch(() => {});
  if (document.readyState === 'complete') setTimeout(boot, 1500);
  else window.addEventListener('load', () => setTimeout(boot, 1500), { once: true });
  // أخطاء قبل جهوز المكتبة تنحفظ وتنبعث بعدها
  window.addEventListener('error', (e) => { if (!sentry) reportError(e.error || e.message); });
  window.addEventListener('unhandledrejection', (e) => { if (!sentry) reportError(e.reason); });
}
