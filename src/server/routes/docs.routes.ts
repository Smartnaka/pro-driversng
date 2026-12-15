import type { Express, Request, Response } from 'express';
import swaggerUi, { type SwaggerUiOptions } from 'swagger-ui-express';
import { isVercelRuntime } from '../config/runtime.ts';
import { generateOpenApiSpec } from '../docs/openapi.ts';

const SWAGGER_CDN_BASE = 'https://cdn.jsdelivr.net/npm/swagger-ui-dist@5';

export function buildSwaggerUiOptions(): SwaggerUiOptions {
  return {
    explorer: true,
    customSiteTitle: 'ProDriversNG API Documentation',
    swaggerOptions: {
      url: '/api/openapi.json',
      persistAuthorization: true,
      displayRequestDuration: true,
      docExpansion: 'none',
      filter: true,
    },
  };
}

export function registerDocsRoutes(app: Express): void {
  const sendOpenApiSpec = (_req: Request, res: Response) => {
    const spec = generateOpenApiSpec(app);
    res.setHeader('Cache-Control', 'no-store');
    res.json(spec);
  };

  app.get('/api/openapi.json', sendOpenApiSpec);
  app.get('/api/docs.json', sendOpenApiSpec);

  const baseOptions = buildSwaggerUiOptions();

  if (isVercelRuntime()) {
    const vercelOptions: SwaggerUiOptions = {
      ...baseOptions,
      customCssUrl: `${SWAGGER_CDN_BASE}/swagger-ui.css`,
      customJs: [
        `${SWAGGER_CDN_BASE}/swagger-ui-bundle.js`,
        `${SWAGGER_CDN_BASE}/swagger-ui-standalone-preset.js`,
      ],
    };
    const html = swaggerUi.generateHTML(undefined, vercelOptions);
    app.get('/api/docs', (_req, res) => {
      res.type('html').send(html);
    });
    app.get('/api/docs/', (_req, res) => {
      res.type('html').send(html);
    });
    return;
  }

  app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(null, baseOptions));
}
