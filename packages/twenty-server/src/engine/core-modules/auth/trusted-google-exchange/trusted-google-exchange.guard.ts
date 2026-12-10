import { createHash, timingSafeEqual } from 'crypto';

import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  Logger,
} from '@nestjs/common';

import { type Request } from 'express';

import { TrustedGoogleExchangeException } from 'src/engine/core-modules/auth/trusted-google-exchange/trusted-google-exchange.exception';
import { parseTrustedGoogleExchangeList } from 'src/engine/core-modules/auth/trusted-google-exchange/utils/parse-trusted-google-exchange-list.util';
import { TwentyConfigService } from 'src/engine/core-modules/twenty-config/twenty-config.service';

export const TRUSTED_GOOGLE_EXCHANGE_MIN_SECRET_LENGTH = 32;

const sha256 = (value: string) => createHash('sha256').update(value).digest();

// Gate for the trusted Google exchange routes: the feature must be enabled and
// fully configured, and the caller must present the service secret.
@Injectable()
export class TrustedGoogleExchangeGuard implements CanActivate {
  private readonly logger = new Logger(TrustedGoogleExchangeGuard.name);

  constructor(private readonly twentyConfigService: TwentyConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    if (!this.twentyConfigService.get('TRUSTED_GOOGLE_EXCHANGE_ENABLED')) {
      throw new TrustedGoogleExchangeException('NOT_FOUND', 404, 'Not found');
    }

    const secret =
      this.twentyConfigService.get('TRUSTED_GOOGLE_EXCHANGE_SECRET') ?? '';
    const audiences = parseTrustedGoogleExchangeList(
      this.twentyConfigService.get('TRUSTED_GOOGLE_EXCHANGE_AUDIENCES'),
    );
    const hostedDomains = parseTrustedGoogleExchangeList(
      this.twentyConfigService.get('TRUSTED_GOOGLE_EXCHANGE_HOSTED_DOMAINS'),
    );

    // Fail closed: enabled but incomplete answers exactly like disabled. The
    // exchange resolves the default workspace, so multi-workspace is refused.
    if (
      secret.length < TRUSTED_GOOGLE_EXCHANGE_MIN_SECRET_LENGTH ||
      audiences.length === 0 ||
      hostedDomains.length === 0 ||
      this.twentyConfigService.get('IS_MULTIWORKSPACE_ENABLED')
    ) {
      this.logger.error(
        'Trusted Google exchange is enabled but misconfigured: it needs a secret of 32+ characters, audiences, hosted domains, and single-workspace mode',
      );
      throw new TrustedGoogleExchangeException('NOT_FOUND', 404, 'Not found');
    }

    const header = context.switchToHttp().getRequest<Request>()
      .headers.authorization;
    const presented =
      typeof header === 'string' && header.startsWith('Bearer ')
        ? header.slice('Bearer '.length)
        : '';

    // Digests have equal length, so the comparison leaks neither content nor
    // length of the secret.
    if (
      presented.length === 0 ||
      !timingSafeEqual(sha256(presented), sha256(secret))
    ) {
      throw new TrustedGoogleExchangeException(
        'INVALID_SERVICE_CREDENTIAL',
        401,
        'Invalid service credential',
      );
    }

    return true;
  }
}
