import { sendData, sendPage } from "../../lib/response.js";
import { toObjectId } from "../../lib/mongo.js";
import * as usersService from "./users.service.js";

export async function createUser(req, res) {
  const user = await usersService.createUser(req.validated.body);
  return sendData(res, 201, user);
}

export async function listUsers(req, res) {
  const page = await usersService.listUsers(req.validated.query);
  return sendPage(res, page);
}

export async function getUser(req, res) {
  const user = await usersService.getUserById(toObjectId(req.validated.params.id));
  return sendData(res, 200, user);
}

export async function updateUser(req, res) {
  const user = await usersService.updateUser(
    toObjectId(req.validated.params.id),
    req.user,
    req.validated.body,
  );
  return sendData(res, 200, user);
}

export async function getMe(req, res) {
  const user = await usersService.getCurrentUser(req.user.id);
  return sendData(res, 200, user);
}
