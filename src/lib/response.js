export function sendData(res, status, data) {
  return res.status(status).json({ data });
}

export function sendPage(res, page, status = 200) {
  return res.status(status).json(page);
}
