import { queryAuditEnabled, queryAuditMiddleware } from './common/query-audit';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe, Logger } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import helmet from 'helmet';
import * as Sentry from '@sentry/nestjs';
import { OpenObserveLogger } from './common/logger/openobserve-logger.service';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const cookieParser = require('cookie-parser');

async function bootstrap() {
  const logger = new Logger('Bootstrap');

  const isProduction = process.env.NODE_ENV === 'production';

  // Initialize Bugsink (Sentry-compatible) - Only in Production
  if (isProduction && process.env.BUGSINK_DSN) {
    Sentry.init({
      dsn: process.env.BUGSINK_DSN,
      environment: process.env.NODE_ENV || 'production',
      tracesSampleRate: 1.0,
      debug: false,
      integrations: [],
    });
    logger.log('🐛 Bugsink error tracking initialized');
  } else {
    logger.log('🛡️ Bugsink disabled (Not in production or DSN missing)');
  }

  // Create app with OpenObserve logger
  const app = await NestFactory.create(AppModule, {
    logger: new OpenObserveLogger(),
    bufferLogs: true,
  });

  // Which proxies may report the client's address (X-Forwarded-For). Rate limiting keys on
  // req.ip. Direct API calls come through Coolify's proxy (1 hop), but sign-in calls also pass
  // the frontend's /api/auth proxy (and Cloudflare on school subdomains), so a hop count can't fit
  // both. Prefer a list of trusted proxy addresses, e.g.
  //   TRUST_PROXY="loopback, uniquelocal, <server public IP>, <Cloudflare ranges>"
  // Express then takes the first address from the right that isn't one of those: the visitor.
  // Trusting too much lets a client fake its IP; too little makes every visitor look the same.
  const trustProxy = process.env.TRUST_PROXY ?? (process.env.NODE_ENV === 'production' ? '1' : 'loopback');
  app.getHttpAdapter().getInstance().set('trust proxy', /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy === 'true' ? true : trustProxy === 'false' ? false : trustProxy);

  // Removed global prefix - routes are directly accessible
  // Swagger docs will be available at /api

  // Security: Helmet middleware for HTTP security headers
  // Protects against XSS, clickjacking, MIME sniffing, and other attacks
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          scriptSrc: ["'self'"],
          imgSrc: ["'self'", 'data:', 'https:'],
        },
      },
      // Only disable crossOriginEmbedderPolicy in development for Swagger UI
      crossOriginEmbedderPolicy: isProduction,
    })
  );

  if (queryAuditEnabled) app.use(queryAuditMiddleware);

  // Cookie parser for httpOnly refresh token cookies
  app.use(cookieParser());

  // Global exception filter is now registered as a provider in AppModule
  // to enable dependency injection for ErrorsService

  // Global validation pipe with strict transformation
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: {
        enableImplicitConversion: true,
      },
    })
  );

  // CORS configuration - allow credentials for httpOnly cookies
  const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
  // Support comma-separated list of allowed origins e.g. "https://app.com,https://staging.app.com"
  const allowedOrigins = frontendUrl
    .split(',')
    .map((u) => u.trim())
    .filter(Boolean);

  app.enableCors({
    origin: (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
      // Allow requests with no origin (mobile apps, curl, server-to-server)
      if (!origin) return callback(null, true);

      const isLocalhost = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
      const isProductionDomain =
        origin.endsWith('.myschoolbud.com') ||
        origin === 'https://myschoolbud.com' ||
        origin === 'https://www.myschoolbud.com';
      const extraPortalOrigins = (process.env.PORTAL_EXTRA_ORIGINS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const isConfiguredOrigin = [...allowedOrigins, ...extraPortalOrigins].some(
        (allowed) => origin === allowed || origin.startsWith(allowed),
      );
      const isLocalPortal = /^https?:\/\/[a-z0-9-]+\.localhost(:\d+)?$/.test(origin);

      if (isLocalhost || isLocalPortal || isProductionDomain || isConfiguredOrigin) {
        callback(null, true);
      } else {
        logger.warn(`CORS blocked for origin: ${origin}`);
        callback(new Error('Not allowed by CORS'));
      }
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-tenant-id', 'x-portal-school-id', 'x-msb-slug'],
  });

  // A refused origin is the caller's problem, not a server fault: 403, not a logged 500
  app.use((err: any, _req: any, res: any, next: any) => {
    if (err?.message === 'Not allowed by CORS') {
      return res.status(403).json({ success: false, statusCode: 403, message: 'This site is not allowed to call the API.' });
    }
    return next(err);
  });

  // Swagger/OpenAPI configuration - ONLY enabled in non-production environments
  if (!isProduction) {
    const config = new DocumentBuilder()
      .setTitle('Schoolbud API')
      .setDescription('Multi-Tenant Digital Education Identity Platform - Chain-of-Trust Registry')
      .setVersion('1.0.0')
      .addBearerAuth(
        {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          name: 'JWT',
          description: 'Enter JWT token',
          in: 'header',
        },
        'JWT-auth'
      )
      .addTag('auth', 'Authentication endpoints')
      .addTag('onboarding', 'Student onboarding and bulk import')
      .addTag('students', 'Student management')
      .addTag('schools', 'School/tenant management')
      .addTag('transfers', 'Student transfer requests')
      .build();

    // Cast app to satisfy Swagger types when workspace has duplicate @nestjs/common in node_modules
    const document = SwaggerModule.createDocument(app as any, config);
    // Setup swagger at /api to serve as API documentation endpoint
    SwaggerModule.setup('api', app as any, document, {
      swaggerOptions: {
        persistAuthorization: true,
      },
    });

    // Expose swagger JSON for codegen (development only)
    app.getHttpAdapter().get('/swagger-json', (req, res) => {
      res.json(document);
    });

    logger.log(
      `📚 Swagger docs available at http://localhost:${process.env.PORT || 4000}/api`
    );
    logger.log(`📦 Swagger JSON at http://localhost:${process.env.PORT || 4000}/swagger-json`);
  } else {
    logger.log('🔒 Swagger documentation disabled in production');
  }

  const port = process.env.PORT || 4000;
  await app.listen(port, '0.0.0.0');
  logger.log(`🚀 myschoolbud API running on http://0.0.0.0:${port}`);
}

bootstrap();
