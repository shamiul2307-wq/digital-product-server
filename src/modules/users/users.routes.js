import { Router } from "express";
import { idParamsSchema } from "../../schemas/common.js";
import { verifyAdmin } from "../../middleware/auth.js";
import { validate } from "../../middleware/validate.js";
import * as usersController from "./users.controller.js";
import {
  createUserSchema,
  listUsersQuerySchema,
  updateUserSchema
} from "./users.schemas.js";

const usersRouter = Router();

usersRouter.use(verifyAdmin);

usersRouter.post(
  "/",
  validate({ body: createUserSchema }),
  usersController.createUser
);

usersRouter.get(
  "/",
  validate({ query: listUsersQuerySchema }),
  usersController.listUsers
);

usersRouter.get(
  "/:id",
  validate({ params: idParamsSchema }),
  usersController.getUser
);

usersRouter.patch(
  "/:id",
  validate({ params: idParamsSchema, body: updateUserSchema }),
  usersController.updateUser
);

export default usersRouter;
 
