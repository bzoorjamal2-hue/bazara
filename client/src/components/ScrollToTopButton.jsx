import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

// زر «العودة للأعلى» عائم — يظهر بعد التمرير لأسفل بمسافة كافية على الصفحات الطويلة.
//
// ترتيب الأزرار العائمة بالموقع (نمط المتاجر العالمية):
//   جهة النهاية (end): واتساب — زر التواصل الأساسي، بالأسفل ليسهل الوصول إليه.
//   جهة البداية (start): عمود عمودي — مساعِدة الأناقة بالأسفل، وهذا الزر فوقها.
// زر المساعِدة لا يظهر بكل الصفحات، فلا نخمّن موضعه من المسار (جرّبناه فأخطأ: المساعِدة
// تظهر بالرئيسية أيضاً لا بصفحات /store/ وحدها). بدلاً من ذلك نقيس الزر نفسه وقت العرض
// ونجلس فوقه بفراغ ثابت — يبقى الترتيب صحيحاً مهما تغيّر مقاسه أو موضعه لاحقاً.

export default function ScrollToTopButton() {
  const { t } = useTranslation();
  const [show, setShow] = useState(false);

  // الجلوسُ فوقَ زرِّ المساعِدةِ بالتنسيقِ لا بالقياس: المساعِدةُ تعلّقُ ‎data-fab-stylist‎ على
  // ‎<html>‎ ما دامت ظاهرة، فيضبطُ index.css ‎--bz-fab-stack‎. كان القياسُ يبحثُ عن أوّلِ زرِّ
  // مساعِدةٍ بالصفحة — والصفحاتُ التي زرناها تبقى مبنيّةً مخفيّةً (‎<Activity>‎ بـApp.jsx)،
  // فيجدُ نسخةَ متجرٍ مخفيّةً ارتفاعُها صفر ويقعدُ فوقَ الظاهرةِ تماماً.
  useEffect(() => {
    const update = () => setShow(window.scrollY > 600);
    update();
    window.addEventListener('scroll', update, { passive: true });
    return () => window.removeEventListener('scroll', update);
  }, []);

  if (!show) return null;
  return (
    <button
      type="button"
      onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
      aria-label={t('common.backToTop')}
      title={t('common.backToTop')}
      className="bz-fab bz-fab-pos fixed start-5 z-40 flex h-11 w-11 items-center justify-center rounded-full animate-fade-in"
      style={{ bottom: `calc(env(safe-area-inset-bottom, 0px) + var(--bz-fab-bottom) + var(--bz-fab-stack, 0px))` }}
    >
      {/* نصفُ قطرِ الزرّ كإخوتِه: ٢٠ من ٤٤ كانت ٤٥٪ بينما الأُخريانِ ٥٠٪،
          فيبدو السهمُ أنحلَ منهما بلا سبب */}
      <svg viewBox="0 0 24 24" className="h-[22px] w-[22px]" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 19V5M5 12l7-7 7 7" />
      </svg>
    </button>
  );
}
