import 'reflect-metadata';
import { Controller, Get, Header, Inject, Module, ServiceUnavailableException } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import type { OpenAPIObject } from '@nestjs/swagger';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import pino from 'pino';
import { documentedRoutes } from './routes';

export interface AppDependencies {
  ready(): Promise<void>;
  metrics?(): Promise<string>;
  trustedProxyIps?: string[];
  /** Better Auth handler; mounted before any JSON parser. */
  authHandler?: RequestHandler;
  api?: RequestHandler;
  account?: RequestHandler;
}

const dependencies = Symbol('dependencies');
export const logger = pino({ level: process.env.LOG_LEVEL ?? 'info', redact: ['req.headers.cookie', 'req.headers.authorization'] });

@Controller('internal')
class InternalController {
  constructor(@Inject(dependencies) private readonly deps: AppDependencies) {}

  @Get('health/live')
  live() { return { status: 'ok' }; }

  @Get('health/ready')
  async ready() {
    try { await this.deps.ready(); return { status: 'ok' }; }
    catch { throw new ServiceUnavailableException('Dependency unavailable'); }
  }

  @Get('metrics')
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  async metrics() {
    try { await this.deps.ready(); return await this.deps.metrics?.() ?? 'scamtracker_ready 1\n'; }
    catch { throw new ServiceUnavailableException('Metrics unavailable'); }
  }
}

async function nest(controllers: (new (...args: never[]) => unknown)[], deps: AppDependencies) {
  @Module({ controllers, providers: [{ provide: dependencies, useValue: deps }] })
  class AppModule {}
  const app = await NestFactory.create(AppModule, new ExpressAdapter(), { logger: false, bodyParser: false });
  app.use((_req: Request, res: Response, next: NextFunction) => {
    const requestId = randomUUID();
    res.locals.requestId = requestId;
    res.setHeader('x-request-id', requestId);
    // The API only returns data, never pages: nothing may frame, sniff or run it. File responses set their own CSP.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    res.on('finish', () => logger.info({ requestId, statusCode: res.statusCode }, 'request completed'));
    next();
  });
  return app;
}

export async function createApps(deps: AppDependencies) {
  const publicApp = await nest([], deps);
  const express = publicApp.getHttpAdapter().getInstance();
  express.disable('x-powered-by');
  if (deps.trustedProxyIps?.length) express.set('trust proxy', deps.trustedProxyIps);
  if (deps.authHandler) express.all('/api/auth/{*path}', deps.authHandler);
  if (deps.api) publicApp.use('/api/v1', deps.api);
  if (deps.account) publicApp.use('/api/v1/me', deps.account);
  // One plain shape for unknown routes instead of the framework's "Cannot GET <path>".
  publicApp.use((_req: Request, res: Response) => { res.status(404).json({ code: 'NOT_FOUND' }); });
  const internalApp = await nest([InternalController], deps);
  return { publicApp, internalApp, openApi: openApiDocument() };
}

export function openApiDocument(): OpenAPIObject {
  const paths: OpenAPIObject['paths'] = {};
  for (const [method, route, summary] of documentedRoutes) {
    const parameters = [...route.matchAll(/\{([^}]+)\}/g)].map(([, name]) => ({ in: 'path' as const, name, required: true, schema: { type: 'string' as const } }));
    paths['/api/v1' + route] = { ...paths['/api/v1' + route], [method]: { summary, parameters, responses: { 200: { description: summary } } } };
  }
  return { openapi: '3.0.0', info: { title: 'ScamTracker', version: '3.0.0' }, paths };
}

if (process.argv.includes('--openapi')) {
  mkdirSync('artifacts', { recursive: true });
  writeFileSync('artifacts/openapi.json', JSON.stringify(openApiDocument(), null, 2) + '\n');
}
