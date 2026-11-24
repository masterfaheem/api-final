export class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, message: string, code = "error") {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export const badRequest = (m: string) => new HttpError(400, m, "bad_request");
export const notFound = (m = "Not found") => new HttpError(404, m, "not_found");