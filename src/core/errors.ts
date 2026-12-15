import type { ErrorRequestHandler } from 'express';
import type { ZodType } from 'zod';

export class AppError extends Error {
  constructor(readonly status: number, readonly code: string, readonly details?: Record<string, unknown>) {
    super(code);
  }
}

export function parse<T>(schema: ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const fieldErrors: Record<string, string> = {};
  for (const issue of result.error.issues) {
    const key = issue.path.join('.') || 'request';
    fieldErrors[key] ??= issue.message;
  }
  throw new AppError(422, 'INVALID_REQUEST', { fieldErrors });
}

export function errorHandler(log: { error(data: object, message: string): void }): ErrorRequestHandler {
  return (error, _req, res, next) => {
    if (res.headersSent) { next(error); return; }
    if (error instanceof AppError) {
      if (error.status === 429 && error.details?.retryAfter) res.setHeader('Retry-After', String(error.details.retryAfter));
      res.status(error.status).json({ code: error.code, ...error.details });
      return;
    }
    if (error?.type === 'entity.too.large' || error?.status === 413) { res.status(413).json({ code: 'PAYLOAD_TOO_LARGE' }); return; }
    if (error?.status === 400 || error?.type === 'entity.parse.failed') { res.status(400).json({ code: 'INVALID_REQUEST' }); return; }
    log.error({ requestId: res.locals.requestId, name: error?.name, message: String(error?.message ?? '').slice(0, 200) }, 'request failed');
    res.status(503).json({ code: 'SERVICE_UNAVAILABLE' });
  };
}
