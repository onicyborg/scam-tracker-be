import 'reflect-metadata';
import { Body, Controller, Get, Header, HttpCode, Inject, Module, ModuleMetadata, Post, Req, ServiceUnavailableException, BadRequestException } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import { ApiBody, ApiExcludeController, ApiOkResponse, DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { json, type ErrorRequestHandler, type Request, type Response, type NextFunction, type RequestHandler } from 'express';
import pino from 'pino';
import { z } from 'zod';
import echo from '../contracts/echo-v1.json';
import contract from '../contracts/smoke-v1.json';
import { CheckerController, checkerDependency, sendCheckerError } from './checker/controller';
import type { Checker } from './checker/service';
import { documentReportRoutes } from './reports/routes';
import { documentOperations } from './operations/routes';
import { documentCases } from './cases/routes';
import { documentPhase07 } from './phase07-routes';

export interface Dependencies {
  ready(): Promise<void>;
  enqueue(requestId: string): Promise<string>;
  checker?: Checker;
  trustedProxyIps?: string[];
  metrics?(): Promise<string>;
  reportsHandler?: RequestHandler;
  operationsHandler?: RequestHandler;
  casesHandler?: RequestHandler;
  phase07Handler?: RequestHandler;
  internalExportHandler?: RequestHandler;
}

const dependencies = Symbol('dependencies');
const logger = pino();
const message = z.object({ message: z.string().min(1).max(200) }).strict();
const messageSchema = { type: 'string' as const, minLength: 1, maxLength: 200 };

@Controller()
class EchoController {
  @Post(echo.path)
  @HttpCode(200)
  @ApiBody({ schema: { type: 'object', required: ['message'], properties: { message: messageSchema } } })
  @ApiOkResponse({ schema: { type: 'object', required: ['message', 'requestId'], properties: { message: messageSchema, requestId: { type: 'string', format: 'uuid' } } } })
  echo(@Body() body: unknown, @Req() req: Request) {
    const result = message.safeParse(body);
    if (!result.success) throw new BadRequestException('Invalid message');
    return { message: result.data.message, requestId: req.res!.locals.requestId };
  }
}

@ApiExcludeController()
@Controller('internal')
class InternalController {
  constructor(@Inject(dependencies) private readonly deps: Dependencies) {}

  @Get('health/live')
  live() {
    return { status: 'ok' };
  }

  @Get('health/ready')
  async ready() {
    try {
      await this.deps.ready();
      return { status: 'ok' };
    } catch {
      throw new ServiceUnavailableException('Dependency unavailable');
    }
  }

  @Get('metrics')
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  async metrics() {
    try {
      await this.deps.ready();
      return await this.deps.metrics?.() ?? 'scamtracker_ready 1\n';
    } catch {
      throw new ServiceUnavailableException('Metrics unavailable');
    }
  }

  @Post('foundation/smoke')
  async enqueue(@Req() req: Request) {
    const requestId = req.res!.locals.requestId as string;
    const jobId = await this.deps.enqueue(requestId);
    logger.info({ jobId, requestId }, 'foundation job queued');
    return { jobId, requestId, version: contract.version };
  }
}

async function mount(controllers: ModuleMetadata['controllers'], deps: Dependencies) {
  @Module({ controllers, providers: [{ provide: dependencies, useValue: deps }, { provide: checkerDependency, useValue: deps.checker ?? null }] })
  class AppModule {}

  const app = await NestFactory.create(AppModule, new ExpressAdapter(), { logger: false });
  app.use((_req: Request, res: Response, next: NextFunction) => {
    const requestId = randomUUID();
    res.locals.requestId = requestId;
    res.setHeader('x-request-id', requestId);
    res.on('finish', () => logger.info({ requestId, statusCode: res.statusCode }, 'request completed'));
    next();
  });
  return app;
}

export async function createApps(deps: Dependencies, authHandler?: RequestHandler, accountHandler?: RequestHandler, staffHandler?: RequestHandler, profileHandler?: RequestHandler) {
  const publicApp = await mount([EchoController, CheckerController], deps);
  if (deps.trustedProxyIps?.length) publicApp.getHttpAdapter().getInstance().set('trust proxy', deps.trustedProxyIps);
  const parseCheckerBody = json({ limit: '4kb' });
  const rejectBody: ErrorRequestHandler = (error, _req, res, _next) => {
    // Express requires four arguments to recognize error middleware.
    void _next;
    sendCheckerError(res, error.status === 413 ? 413 : 400, 'INVALID_INPUT');
  };
  publicApp.use('/api/v1/checks', (_req: Request, res: Response, next: NextFunction) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
    next();
  }, (req: Request, res: Response, next: NextFunction) => parseCheckerBody(req, res, next), rejectBody);
  if (deps.reportsHandler) publicApp.use('/api/v1', deps.reportsHandler);
  if (deps.operationsHandler) publicApp.use('/api/v1', deps.operationsHandler);
  if (deps.casesHandler) publicApp.use('/api/v1', deps.casesHandler);
  if (deps.phase07Handler) publicApp.use('/api/v1', deps.phase07Handler);
  if (authHandler) publicApp.getHttpAdapter().getInstance().all('/api/auth/{*path}', authHandler);
  if (accountHandler) publicApp.use('/api/v1/me', accountHandler);
  if (staffHandler) publicApp.use('/api/v1/admin', staffHandler);
  if (profileHandler) publicApp.getHttpAdapter().getInstance().get('/api/v1/profiles/:id', profileHandler);
  const internalApp = await mount([InternalController], deps);
  if (deps.internalExportHandler) internalApp.use('/internal', deps.internalExportHandler);
  const openApi = SwaggerModule.createDocument(publicApp, new DocumentBuilder().setTitle('ScamTracker').setVersion('1.0.0').build());
  documentReportRoutes(openApi);
  documentOperations(openApi);
  documentCases(openApi);
  documentPhase07(openApi);
  return { publicApp, internalApp, openApi };
}

if (process.argv.includes('--openapi')) {
  const unused = async (): Promise<never> => { throw new Error('Dependency unavailable in contract generation'); };
  void createApps({ ready: unused, enqueue: unused }).then(async ({ publicApp, internalApp, openApi }) => {
    mkdirSync('artifacts', { recursive: true });
    writeFileSync('artifacts/openapi.json', JSON.stringify(openApi, null, 2) + '\n');
    await Promise.all([publicApp.close(), internalApp.close()]);
  });
}
