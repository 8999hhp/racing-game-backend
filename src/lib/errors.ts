export class HttpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function badRequest(message: string, details?: unknown): HttpError {
  return new HttpError(400, 'VALIDATION_ERROR', message, details);
}

export function unauthorized(message = '请先登录车手账号'): HttpError {
  return new HttpError(401, 'UNAUTHORIZED', message);
}

export function forbidden(message = '没有权限执行此操作'): HttpError {
  return new HttpError(403, 'FORBIDDEN', message);
}

export function notFound(message = '资源不存在'): HttpError {
  return new HttpError(404, 'NOT_FOUND', message);
}

export function conflict(code: string, message: string): HttpError {
  return new HttpError(409, code, message);
}

export function unprocessable(code: string, message: string, details?: unknown): HttpError {
  return new HttpError(422, code, message, details);
}

export function tooManyRequests(message = '操作过于频繁，请稍后再试'): HttpError {
  return new HttpError(429, 'RATE_LIMITED', message);
}
