import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  Logger,
} from '@nestjs/common';

import { type Response } from 'express';

import { TrustedGoogleExchangeException } from 'src/engine/core-modules/auth/trusted-google-exchange/trusted-google-exchange.exception';

// Every error on these routes leaves as { error: { code, message } }. Anything
// unexpected is logged and answered with a generic 500: internals never reach
// the caller.
@Catch()
export class TrustedGoogleExchangeExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(
    TrustedGoogleExchangeExceptionFilter.name,
  );

  catch(exception: unknown, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();

    if (exception instanceof TrustedGoogleExchangeException) {
      return response.status(exception.status).json({
        error: { code: exception.code, message: exception.message },
      });
    }

    this.logger.error(
      'Unexpected error in trusted Google exchange',
      exception instanceof Error ? exception.stack : String(exception),
    );

    return response.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Internal error' },
    });
  }
}
