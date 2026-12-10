import {
  Body,
  Controller,
  HttpCode,
  Post,
  UseFilters,
  UseGuards,
} from '@nestjs/common';

import { ApiPath } from 'twenty-shared/types';

import { TrustedGoogleExchangeExceptionFilter } from 'src/engine/core-modules/auth/trusted-google-exchange/trusted-google-exchange-exception.filter';
import { TrustedGoogleExchangeException } from 'src/engine/core-modules/auth/trusted-google-exchange/trusted-google-exchange.exception';
import { TrustedGoogleExchangeGuard } from 'src/engine/core-modules/auth/trusted-google-exchange/trusted-google-exchange.guard';
import { TrustedGoogleExchangeService } from 'src/engine/core-modules/auth/trusted-google-exchange/trusted-google-exchange.service';
import { NoPermissionGuard } from 'src/engine/guards/no-permission.guard';
import { PublicEndpointGuard } from 'src/engine/guards/public-endpoint.guard';

const MAX_TOKEN_LENGTH = 8192;
const MAX_NONCE_LENGTH = 256;

const readString = (body: unknown, key: string, maxLength: number): string => {
  const value =
    typeof body === 'object' && body !== null
      ? (body as Record<string, unknown>)[key]
      : undefined;

  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > maxLength
  ) {
    throw new TrustedGoogleExchangeException(
      'INVALID_BODY',
      400,
      `"${key}" must be a non-empty string`,
    );
  }

  return value;
};

@Controller(`${ApiPath.Auth}/trusted-google`)
@UseFilters(TrustedGoogleExchangeExceptionFilter)
@UseGuards(TrustedGoogleExchangeGuard, PublicEndpointGuard, NoPermissionGuard)
export class TrustedGoogleExchangeController {
  constructor(
    private readonly trustedGoogleExchangeService: TrustedGoogleExchangeService,
  ) {}

  @Post('exchange')
  @HttpCode(200)
  async exchange(@Body() body: unknown) {
    return this.trustedGoogleExchangeService.exchange(
      readString(body, 'idToken', MAX_TOKEN_LENGTH),
      readString(body, 'nonce', MAX_NONCE_LENGTH),
    );
  }

  @Post('refresh')
  @HttpCode(200)
  async refresh(@Body() body: unknown) {
    return this.trustedGoogleExchangeService.refresh(
      readString(body, 'refreshToken', MAX_TOKEN_LENGTH),
    );
  }

  @Post('revoke')
  @HttpCode(204)
  async revoke(@Body() body: unknown) {
    await this.trustedGoogleExchangeService.revoke(
      readString(body, 'refreshToken', MAX_TOKEN_LENGTH),
    );
  }
}
