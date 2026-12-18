import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import {
  listMyProducts,
  createProduct,
  updateProduct,
  deleteProduct,
  setProductVisibility,
  aiFillProduct,
} from '../controllers/product.controller.js';
import { requireAuth } from '../middleware/auth.js';
import { handleValidation, productRules, idParamRule } from '../middleware/validate.js';

const router = Router();

// «منتجٌ من صورة» ينادي مزوّدَ الذكاء: سقفٌ يكفي جلسةَ إضافةِ قطعٍ كاملةٍ
// (أربعونَ قطعةً بربعِ ساعة) ولا يجعلُ الزرَّ صنبوراً مفتوحاً.
const aiFillLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'استخدمتِ التعبئة الذكيّة كثير بوقت قصير. استريحي دقائق ثم أكملي.' },
});

// كل المسارات تتطلب تسجيل دخول، والملكية تُفحص داخل المتحكم
router.get('/', requireAuth, listMyProducts);
router.post('/ai-fill', requireAuth, aiFillLimiter, aiFillProduct);
router.post('/', requireAuth, productRules, handleValidation, createProduct);
router.put('/:id', requireAuth, idParamRule, productRules, handleValidation, updateProduct);
router.patch('/:id/visibility', requireAuth, idParamRule, handleValidation, setProductVisibility);
router.delete('/:id', requireAuth, idParamRule, handleValidation, deleteProduct);

export default router;
