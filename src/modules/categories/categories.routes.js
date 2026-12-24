import { Router } from "express";
import { idParamsSchema } from "../../schemas/common.js";
import { verifyAdmin } from "../../middleware/auth.js";
import { validate } from "../../middleware/validate.js";
import * as categoriesController from "./categories.controller.js";
import { createCategorySchema, updateCategorySchema } from "./categories.schemas.js";

const categoriesRouter = Router();

categoriesRouter.get("/", categoriesController.listCategories);
categoriesRouter.get(
  "/:id",
  validate({ params: idParamsSchema }),
  categoriesController.getCategory,
);

categoriesRouter.post(
  "/",
  verifyAdmin,
  validate({ body: createCategorySchema }),
  categoriesController.createCategory,
);
categoriesRouter.patch(
  "/:id",
  verifyAdmin,
  validate({ params: idParamsSchema, body: updateCategorySchema }),
  categoriesController.updateCategory,
);
categoriesRouter.delete(
  "/:id",
  verifyAdmin,
  validate({ params: idParamsSchema }),
  categoriesController.deleteCategory,
);

export default categoriesRouter;
