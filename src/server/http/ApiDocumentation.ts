// Serve the localized OpenAPI contract through both Swagger entry points.
import type { Express } from 'express';
import swaggerUi from 'swagger-ui-express';
import openApi from '../../locales/openapi.json' with { type: 'json' };

export const openApiDocument = openApi;

export function mountApiDocumentation(app: Express): void {
  const options = {
    swaggerUrl: '/openapi.json',
    customSiteTitle: openApi.info.title,
    swaggerOptions: { withCredentials: true, validatorUrl: null },
  };
  app.get('/openapi.json', (_request, response) => response.json(openApi));
  app.use(['/doc', '/api-docs'], swaggerUi.serveFiles(undefined, options), swaggerUi.setup(undefined, options));
}
