// مراقبة الأخطاء عبر Sentry — يصلك إيميل/إشعار بكلّ خطأ بالخادم قبل ما تشتكي زبونة.
// لا يعمل إلّا إذا وُضع المتغيّر SENTRY_DSN بإعدادات Render (Environment).
// بلا المتغيّر: لا شيء يُحمَّل ولا يُرسَل، والخادم يعمل كالعادة تماماً.
import * as Sentry from '@sentry/node';

export const sentryOn = Boolean(process.env.SENTRY_DSN);

if (sentryOn) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.NODE_ENV || 'development',
    release: process.env.RENDER_GIT_COMMIT || undefined,
    tracesSampleRate: 0, // أخطاء فقط — لا تتبّع أداء (يستهلك حصّة الخطّة المجانية)
    sendDefaultPii: false, // لا نرسل عناوين IP ولا كوكيز الزبائن
    integrations: [
      // لدينا حارس انهيار خاصّ بنا (index.js) يُبقي الخادم حيّاً — Sentry يسجّل فقط ولا يُطفئ العملية
      Sentry.onUncaughtExceptionIntegration({ exitEvenIfOtherHandlersAreRegistered: false }),
      Sentry.onUnhandledRejectionIntegration({ mode: 'warn' }),
    ],
    beforeSend(event) {
      // لا نرسل أجسام الطلبات (فيها أرقام جوّالات وعناوين)
      if (event.request) { delete event.request.data; delete event.request.cookies; }
      return event;
    },
  });
}

export function reportError(err, req) {
  if (!sentryOn) return;
  Sentry.withScope((scope) => {
    if (req) {
      scope.setTag('route', `${req.method} ${req.baseUrl || ''}${req.route?.path || req.path}`);
      if (req.user?.id) scope.setUser({ id: String(req.user.id) });
    }
    Sentry.captureException(err);
  });
}
