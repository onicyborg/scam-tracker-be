import { Body, Controller, Get, Header, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import { ApiBody, ApiOkResponse, ApiResponse, type ApiResponseNoStatusOptions } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { checkerPaths, type CheckerResult } from '../../contracts/checker-v1';
import { MAX_QRIS_BYTES, parseQris } from '../../contracts/qris-v1';
import { banks, normalizeAccount, wallets } from './providers';
import type { Checker } from './service';

export const checkerDependency = Symbol('checker');

const code = z.string().min(1).max(32);
const number = z.string().min(1).max(32);
const bank = z.object({ bankCode: code, accountNumber: number }).strict();
const wallet = z.object({ providerCode: code, accountNumber: number }).strict();
const qr = z.object({ payload: z.string().min(1).max(MAX_QRIS_BYTES) }).strict();
const errorStatuses: Partial<Record<CheckerResult['status'], number>> = {
  INVALID_INPUT: 422,
  UNSUPPORTED_QR: 422,
  SERVICE_UNAVAILABLE: 503,
  RATE_LIMITED: 429,
};
const errorMessages = {
  INVALID_INPUT: 'Input pengecekan tidak valid.',
  UNSUPPORTED_QR: 'Kode QR tidak didukung.',
  SERVICE_UNAVAILABLE: 'Layanan pengecekan sedang tidak tersedia.',
  RATE_LIMITED: 'Batas pengecekan tercapai.',
} as const;

export function sendCheckerError(response: Response, status: number, code: keyof typeof errorMessages) {
  response.status(status).json({ status: code, code, message: errorMessages[code], requestId: response.locals.requestId });
}
const field = { type: 'string' as const, minLength: 1, maxLength: 32 };
const numberBody = (key: string) => ({
  schema: {
    type: 'object', required: [key, 'accountNumber'], additionalProperties: false,
    properties: { [key]: field, accountNumber: field },
  },
});
const projection: ApiResponseNoStatusOptions = {
  schema: {
    oneOf: [{
      type: 'object', required: ['status'], additionalProperties: false,
      properties: { status: { type: 'string', enum: ['AMBIGUOUS_MATCH', 'INSUFFICIENT_IDENTIFIER', 'NO_REPORTS_FOUND'] } },
    }, {
      type: 'object', required: ['status', 'matchType', 'display', 'approvedReportCount', 'corroboration', 'hasActiveDispute', 'reviewedAt', 'summary', 'disclaimerCode'], additionalProperties: false,
      properties: {
        status: { type: 'string', enum: ['REPORTED', 'CORROBORATED', 'OFFICIAL_CONFIRMATION'] },
        matchType: { type: 'string', enum: ['EXACT_SCOPED_IDENTIFIER'] },
        display: {
          type: 'object', required: ['type', 'maskedIdentifier'], additionalProperties: false,
          properties: { type: { type: 'string', enum: ['BANK', 'WALLET', 'QRIS'] }, maskedIdentifier: { type: 'string' } },
        },
        approvedReportCount: { type: 'integer', minimum: 1 },
        corroboration: { type: 'string', enum: ['NOT_ESTABLISHED', 'ESTABLISHED'] },
        hasActiveDispute: { type: 'boolean' },
        reviewedAt: { type: 'string', format: 'date-time' },
        summary: { type: 'string' },
        disclaimerCode: { type: 'string', enum: ['ALLEGATION_NOT_VERDICT'] },
      },
    }],
  },
};

@Controller()
@ApiResponse({ status: 422, description: 'Invalid input or unsupported QR', example: { status: 'INVALID_INPUT' } })
@ApiResponse({ status: 429, description: 'Lookup quota exceeded', example: { status: 'RATE_LIMITED' } })
@ApiResponse({ status: 503, description: 'Database or limiter unavailable', example: { status: 'SERVICE_UNAVAILABLE' } })
export class CheckerController {
  constructor(@Inject(checkerDependency) private readonly checker: Checker | null) {}

  @Get(checkerPaths.providers)
  @Header('Cache-Control', 'public, max-age=300')
  @ApiOkResponse({ description: 'Supported provider catalog', example: { banks, wallets } })
  providers() { return { banks, wallets }; }

  @Post(checkerPaths.bank)
  @HttpCode(200)
  @ApiBody(numberBody('bankCode'))
  @ApiOkResponse(projection)
  bank(@Body() body: unknown, @Req() request: Request, @Res() response: Response) {
    return this.check(request, response, async checker => {
      const input = bank.safeParse(body);
      if (!input.success) return { status: 'INVALID_INPUT' };
      const { bankCode, accountNumber } = input.data;
      const normalized = normalizeAccount('BANK', bankCode, accountNumber);
      return normalized ? checker.lookup('BANK', bankCode, normalized) : { status: 'INVALID_INPUT' };
    });
  }

  @Post(checkerPaths.wallet)
  @HttpCode(200)
  @ApiBody(numberBody('providerCode'))
  @ApiOkResponse(projection)
  wallet(@Body() body: unknown, @Req() request: Request, @Res() response: Response) {
    return this.check(request, response, async checker => {
      const input = wallet.safeParse(body);
      if (!input.success) return { status: 'INVALID_INPUT' };
      const { providerCode, accountNumber } = input.data;
      const normalized = normalizeAccount('WALLET', providerCode, accountNumber);
      return normalized ? checker.lookup('WALLET', providerCode, normalized) : { status: 'INVALID_INPUT' };
    });
  }

  @Post(checkerPaths.qris)
  @HttpCode(200)
  @ApiBody({ schema: { type: 'object', required: ['payload'], additionalProperties: false, properties: { payload: { ...field, maxLength: MAX_QRIS_BYTES } } } })
  @ApiOkResponse(projection)
  qris(@Body() body: unknown, @Req() request: Request, @Res() response: Response) {
    return this.check(request, response, async checker => {
      const input = qr.safeParse(body);
      if (!input.success) return { status: 'INVALID_INPUT' };
      const result = parseQris(input.data.payload);
      return result.status === 'VALID' ? checker.lookup('QRIS', 'nmid', result.nmid) : { status: result.status };
    });
  }

  private async check(request: Request, response: Response, lookup: (checker: Checker) => Promise<CheckerResult>) {
    let result: CheckerResult;
    try {
      if (!this.checker) throw new Error('Checker unavailable');
      const retryAfter = await this.checker.reserve(request.socket.remoteAddress ?? 'unknown');
      if (retryAfter) {
        response.set('Retry-After', String(retryAfter));
        result = { status: 'RATE_LIMITED' };
      } else {
        result = await lookup(this.checker);
      }
    } catch {
      result = { status: 'SERVICE_UNAVAILABLE' };
    }
    if (result.status in errorMessages) {
      const code = result.status as keyof typeof errorMessages;
      sendCheckerError(response, errorStatuses[code] ?? 500, code);
    } else {
      response.status(200).json(result);
    }
  }
}
