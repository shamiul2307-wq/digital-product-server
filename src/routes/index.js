import { Router } from "express";
import { verifyToken } from "../middleware/auth.js";
import adminRouter from "../modules/admin/admin.routes.js";
import buyerRouter from "../modules/buyer/buyer.routes.js";
import categoriesRouter from "../modules/categories/categories.routes.js";
import checkoutRouter from "../modules/checkout/checkout.routes.js";
import mediaRouter from "../modules/media/media.routes.js";
import ordersRouter from "../modules/orders/orders.routes.js";
import paymentsRouter from "../modules/payments/payments.routes.js";
import productsRouter from "../modules/products/products.routes.js";
import recommendationsRouter from "../modules/recommendations/recommendations.routes.js";
import reviewsRouter from "../modules/reviews/reviews.routes.js";
import sellerApplicationsRouter from "../modules/seller-applications/seller-applications.routes.js";
import sellerRouter from "../modules/seller/seller.routes.js";
import sellersRouter from "../modules/sellers/sellers.routes.js";
import usersRouter from "../modules/users/users.routes.js";
import { getMe } from "../modules/users/users.controller.js";

const apiRouter = Router();

apiRouter.get("/me", verifyToken, getMe);
apiRouter.use("/admin", adminRouter);
apiRouter.use("/buyer", buyerRouter);
apiRouter.use("/categories", categoriesRouter);
apiRouter.use("/checkout", checkoutRouter);
apiRouter.use("/media", mediaRouter);
apiRouter.use("/payments", paymentsRouter);
apiRouter.use("/products", productsRouter);
apiRouter.use("/recommendations", recommendationsRouter);
apiRouter.use("/reviews", reviewsRouter);
apiRouter.use("/seller", sellerRouter);
apiRouter.use("/sellers", sellersRouter);
apiRouter.use("/seller-applications", sellerApplicationsRouter);
apiRouter.use("/orders", ordersRouter);
apiRouter.use("/users", usersRouter);

export default apiRouter;
