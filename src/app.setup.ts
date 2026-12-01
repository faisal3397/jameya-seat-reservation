import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ApiExceptionFilter } from './common/errors/api-exception.filter';
import { DomainError } from './common/errors/domain-error';
import { ErrorCode } from './common/errors/error-codes';

export const API_PREFIX = 'api/v1';

/**
 * HTTP setup shared by main.ts and the tests, so tests exercise the same
 * pipeline as production. The application must be created with rawBody: true
 * for webhook signature checks.
 */
export function configureApp(app: INestApplication): void {
  app.setGlobalPrefix(API_PREFIX);
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: false,
      transform: true,
      exceptionFactory: (errors) =>
        new DomainError(
          ErrorCode.VALIDATION_FAILED,
          errors.flatMap((error) => Object.values(error.constraints ?? {})).join('; '),
        ),
    }),
  );
  app.useGlobalFilters(new ApiExceptionFilter());
  app.enableShutdownHooks();
}
