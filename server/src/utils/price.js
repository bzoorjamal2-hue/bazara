// السعرُ الحيّ للقطعة — نفسُ قاعدةِ العرضِ التي تراها الزبونة (mapProduct).
//
// العرضُ المؤقّتُ إن انتهى وقتُه يعودُ السعرُ الأصليُّ بالعرض، لكنّ عمودَ price بالقاعدةِ
// يبقى على سعرِ العرض. فكان الطلبُ بعد انتهاءِ العرضِ يُحسَبُ بالسعرِ المخفَّضِ الذي لم
// يعُد ظاهراً. من هنا يقرأُ الطلبُ سعرَه، ويعرفُ الكوبونُ أيَّ قطعةٍ «عليها عرض».
export function saleState(p) {
  const price = Number(p.price);
  const old = p.old_price != null ? Number(p.old_price) : null;
  const ends = p.sale_ends_at ? new Date(p.sale_ends_at) : null;
  if (ends && ends <= new Date() && old && old > price) return { price: old, onSale: false };
  return { price, onSale: Boolean(old && old > price) };
}
