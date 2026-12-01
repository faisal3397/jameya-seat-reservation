import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Response } from 'express';
import { DomainError } from './domain-error';
import { ERROR_HTTP_STATUS, ErrorCode } from './error-codes';

interface ErrorBody {
  error: { code: string; message: string };
}

/**
 * The single place where errors become HTTP responses. Every error leaves the
 * API as { "error": { "code", "message" } }.
 */
@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(ApiExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    const { status, body } = this.toResponse(exception);
    response.status(status).json(body);
  }

  private toResponse(exception: unknown): { status: number; body: ErrorBody } {
    if (exception instanceof DomainError) {
      return {
        status: ERROR_HTTP_STATUS[exception.code],
        body: { error: { code: exception.code, message: exception.message } },
      };
    }

    // Framework errors, for example an unknown route or a malformed JSON body.
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const code =
        status === HttpStatus.NOT_FOUND
          ? ErrorCode.NOT_FOUND
          : status < 500
            ? ErrorCode.VALIDATION_FAILED
            : ErrorCode.INTERNAL_ERROR;
      return { status, body: { error: { code, message: exception.message } } };
    }

    this.logger.error('Unhandled error', exception instanceof Error ? exception.stack : exception);
    return {
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      body: { error: { code: ErrorCode.INTERNAL_ERROR, message: 'Internal server error' } },
    };
  }
}
