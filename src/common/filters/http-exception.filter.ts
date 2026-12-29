import { isConnectionError } from '../../database/prisma.service';
import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
  Inject,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { ModuleRef } from '@nestjs/core';
import { ErrorsService, CreateErrorDto } from '../../operations/errors/errors.service';
import { ErrorSeverity } from '@prisma/client';
import * as Sentry from '@sentry/nestjs';

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);
  private errorsService: ErrorsService | null = null;

  constructor(private readonly moduleRef: ModuleRef) { }

  private async getErrorsService(): Promise<ErrorsService | null> {
    if (!this.errorsService) {
      try {
        this.errorsService = this.moduleRef.get(ErrorsService, { strict: false });
      } catch (error) {
        // ErrorsService not available (module not loaded yet)
        return null;
      }
    }
    return this.errorsService;
  }

  async catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let message = 'An unexpected error occurred';
    let details: any = null;
    /** A machine-readable reason a client can act on (e.g. BUD_LIMIT), when the exception sets one. */
    let code: string | undefined;

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const exceptionResponse = exception.getResponse();

      if (typeof exceptionResponse === 'string') {
        message = exceptionResponse;
      } else if (typeof exceptionResponse === 'object' && exceptionResponse !== null) {
        const responseObj = exceptionResponse as any;
        message = responseObj.message || message;
        if (typeof responseObj.code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(responseObj.code)) code = responseObj.code;

        // Handle validation errors
        if (Array.isArray(responseObj.message)) {
          // Clean messages by removing property prefixes (e.g., "owner.phone: message" -> "message")
          // and ensuring distinct messages are processed
          const cleanedMessages = responseObj.message.map((msg: string) => {
            if (typeof msg !== 'string') return msg;

            // If the message contains a colon (NestJS default: "property: error"), take the part after it
            if (msg.includes(': ')) {
              return msg.split(': ')[1];
            }

            // If it starts with a property name and a dot (Nested: "owner.firstName must be..."), 
            // try to strip the dot prefix if the resulting string matches our known formats
            const dotIndex = msg.indexOf('.');
            if (dotIndex > 0 && dotIndex < msg.indexOf(' ')) {
              return msg.substring(dotIndex + 1);
            }

            return msg;
          });

          // Filter unique messages and capitalize them
          // Capitalised, each ending in one full stop (a message that already ends in . ! or ? keeps its own)
          const uniqueMessages = [...new Set(cleanedMessages)].map(m => {
            const str = String(m).trim();
            const cap = str.charAt(0).toUpperCase() + str.slice(1);
            return /[.!?]$/.test(cap) ? cap : `${cap}.`;
          });

          message = uniqueMessages.join(' ');

          // Fallback if formatting results in empty string
          if (!message || message === '.') {
            message = 'Validation failed. Please check your input.';
          }
        }

        // Include error details if available
        if (responseObj.error) {
          details = responseObj.error;
        }
      }
    } else if (exception instanceof Error) {
      // Body-parser refusals (body too large, broken JSON) carry their own 4xx status and a safe message
      const parserStatus = (exception as { status?: unknown; expose?: unknown }).status;
      if (typeof parserStatus === 'number' && parserStatus >= 400 && parserStatus < 500 && (exception as { expose?: unknown }).expose === true) {
        status = parserStatus;
        message = parserStatus === 413 ? 'That request is too large.' : 'The request could not be read. Please check it and try again.';
      } else if (exception.message.includes('Unknown field')) {
        status = HttpStatus.BAD_REQUEST;
        message = 'A system configuration error occurred. Please contact support.';
        this.logger.error(`Prisma field error: ${exception.message}`, exception.stack);
      } else if (exception.message.includes('Unique constraint')) {
        status = HttpStatus.CONFLICT;
        message = 'This record already exists. Please use a different value.';
      } else if (isConnectionError(exception)) {
        status = HttpStatus.SERVICE_UNAVAILABLE;
        message = "We couldn't reach the database just now. Please try again in a moment.";
        this.logger.error(`Database unreachable: ${exception.message.split(/\r?\n/).slice(-2).join(' ').trim()}`);
      } else if (exception.message.includes('Foreign key constraint')) {
        status = HttpStatus.BAD_REQUEST;
        message = 'Invalid reference. The related record does not exist.';
      } else if (this.isEmailServiceError(exception)) {
        // Handle SMTP/email service errors
        status = HttpStatus.SERVICE_UNAVAILABLE;
        message =
          'Unable to send email at this time. The email service is temporarily unavailable. Please try again later or contact support if the issue persists.';
        this.logger.error(`Email service error: ${exception.message}`, exception.stack);
      } else if (exception.message.includes('ThrottlerException')) {
        status = HttpStatus.TOO_MANY_REQUESTS;
        message = 'Too many requests. For security reasons, please wait a few seconds before trying again.';
      } else {
        // Log unexpected errors
        this.logger.error(`Unexpected error: ${exception.message}`, exception.stack);
        message = 'An unexpected error occurred. Please try again later.';
      }
    }

    // Log the error
    this.logger.error(
      `${request.method} ${request.url} - ${status} - ${message}`,
      exception instanceof Error ? exception.stack : undefined
    );

    // Capture error for monitoring (async, don't await to avoid blocking response)
    this.captureErrorForMonitoring(exception, request, status, message).catch((err) => {
      // Silently fail - error capture should never break the application
      this.logger.warn(`Failed to capture error for monitoring: ${err.message}`);
    });

    // A streamed response (server-sent events) has already sent its headers: a second reply
    // throws ERR_HTTP_HEADERS_SENT outside any handler and takes the whole process down.
    if (response.headersSent) {
      if (!response.writableEnded) response.end();
      return;
    }

    // Return user-friendly error response
    response.status(status).json({
      success: false,
      message,
      ...(code ? { code } : {}),
      error: details || (status >= 500 ? 'Internal Error' : 'Validation Error'),
      statusCode: status,
      timestamp: new Date().toISOString(),
      path: request.url,
    });
  }

  /**
   * Capture error for monitoring and analysis
   */
  private async captureErrorForMonitoring(
    exception: unknown,
    request: Request,
    statusCode: number,
    message: string
  ): Promise<void> {
    try {
      const errorsService = await this.getErrorsService();
      if (!errorsService) {
        // ErrorsService not available yet, skip capture
        return;
      }

      // Extract schoolId from request
      let schoolId: string | undefined;
      const user = (request as any).user;

      if (user?.currentSchoolId) {
        schoolId = user.currentSchoolId;
      } else if ((request as any).tenantId) {
        schoolId = (request as any).tenantId;
      } else if (request.headers['x-tenant-id']) {
        const tenantHeader = request.headers['x-tenant-id'] as string;
        // Basic check: IDs are usually long (CUID/UUID), subdomains are shorter/names.
        // CUIDs start with 'c' and are ~25 chars. UUIDs have hyphens and are 36 chars.
        // Validating the ID format prevents DB Foreign Key crashes when a subdomain is sent.
        const isPotentialId = /^[a-z0-9-]{20,}$/i.test(tenantHeader);
        if (isPotentialId) {
          schoolId = tenantHeader;
        }
      }

      // Extract userId from request
      const userId = user?.id;

      // --- Sentry Integration ---
      // Capture the error in Sentry with full context
      Sentry.withScope((scope: Sentry.Scope) => {
        // Tag with school and user IDs for easier filtering
        if (schoolId) scope.setTag('schoolId', schoolId);
        if (userId) {
          scope.setUser({ id: userId, email: user?.email });
        }

        // Add request details to the scope
        scope.setContext('request', {
          method: request.method,
          url: request.url,
          query: request.query,
          headers: request.headers,
        });

        // Set severity based on status code
        if (statusCode >= 500) {
          scope.setLevel('error');
        } else if (statusCode >= 400) {
          scope.setLevel('warning');
        }

        // Capture the exception
        Sentry.captureException(exception);
      });
      // --- End Sentry Integration ---

      // Determine error type
      let errorType = 'UnknownError';
      if (exception instanceof HttpException) {
        errorType = exception.constructor.name;
      } else if (exception instanceof Error) {
        errorType = exception.constructor.name;
      }

      // Determine severity
      let severity: ErrorSeverity = ErrorSeverity.LOW;
      if (statusCode >= 500) {
        severity = ErrorSeverity.HIGH;
      } else if (statusCode === 401 || statusCode === 403) {
        severity = ErrorSeverity.CRITICAL;
      } else if (statusCode >= 400) {
        severity = ErrorSeverity.MEDIUM;
      }

      // Get stack trace
      const stackTrace = exception instanceof Error ? exception.stack : undefined;

      // Build context
      const context: any = {
        method: request.method,
        path: request.path,
        query: request.query,
        ip: request.ip || request.headers['x-forwarded-for'] || 'unknown',
        userAgent: request.headers['user-agent'] || 'unknown',
      };

      // Include body for non-GET requests (sanitize sensitive data)
      if (request.method !== 'GET' && request.body) {
        const sanitizedBody = { ...request.body };
        // Remove sensitive fields
        if (sanitizedBody.password) delete sanitizedBody.password;
        if (sanitizedBody.passwordHash) delete sanitizedBody.passwordHash;
        if (sanitizedBody.token) delete sanitizedBody.token;
        context.body = sanitizedBody;
      }

      // Capture error
      await errorsService.captureError({
        errorType,
        message,
        stackTrace,
        context,
        severity,
        schoolId,
        userId,
      });
    } catch (error) {
      // Silently fail - don't break error handling
      this.logger.warn(`Error in captureErrorForMonitoring: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Check if an error is related to email service (SMTP connection issues)
   * This is a fallback for errors that weren't caught at the controller level
   */
  private isEmailServiceError(error: Error): boolean {
    const errorAny = error as any;

    // Check for network connection errors
    if (
      errorAny.code === 'ETIMEDOUT' ||
      errorAny.code === 'ECONNREFUSED' ||
      errorAny.code === 'ENOTFOUND' ||
      errorAny.code === 'EHOSTUNREACH'
    ) {
      return true;
    }

    // Check for SMTP-specific errors in message
    if (
      error.message &&
      (error.message.includes('SMTP') ||
        error.message.includes('email service') ||
        error.message.includes('mail server') ||
        error.message.includes('connection timeout') ||
        error.message.includes('ECONNREFUSED') ||
        error.message.includes('ETIMEDOUT'))
    ) {
      return true;
    }

    return false;
  }
}
