import type { LoggerService } from '@nestjs/common';
import { eventLog } from '../contracts/observability.server';

// Nest can receive raw driver errors. Suppress arbitrary messages and stacks.
export class JsonLogger implements LoggerService {
  log(): void {
    eventLog('api', 'info', 'framework');
  }
  warn(): void {
    eventLog('api', 'warn', 'framework_warning');
  }
  error(): void {
    eventLog('api', 'error', 'framework_error');
  }
  debug(): void {
    /* Debug payloads may contain private data. */
  }
  verbose(): void {
    /* Verbose payloads may contain private data. */
  }
  fatal(): void {
    eventLog('api', 'error', 'framework_fatal');
  }
}
