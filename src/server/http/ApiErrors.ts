// Consistent JSON for routing failures, body-parser errors and uncaught service failures.
import type { ErrorRequestHandler, RequestHandler, Response } from 'express';
import { apiErrorText } from '../../locales/apiErrors.js';
import { en } from '../../locales/en.js';

export class ApiErrors {
  static send(response: Response, status: number, error: string): void {
    response.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    response.status(status).json({ error });
  }

  static readonly notFound: RequestHandler = (_request, response) => {
    ApiErrors.send(response, 404, apiErrorText.endpointNotFound);
  };

  static handler(fallback: 500 | 503): ErrorRequestHandler {
    return (error, _request, response, next) => {
      if (response.headersSent) { next(error); return; }
      const status = [400, 413, 415].includes(error?.status) ? error.status : fallback;
      const messages: Record<number, string> = {
        400: en.invalid, 413: apiErrorText.tooLarge, 415: apiErrorText.unsupportedMedia,
        500: apiErrorText.internal, 503: en.unavailable,
      };
      ApiErrors.send(response, status, messages[status]);
    };
  }
}
