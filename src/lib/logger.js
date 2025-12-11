/**
 * Structured Logger with Correlation IDs
 * Provides consistent logging format across all Lambda functions
 * Implements correlation ID tracking and structured log formatting
 */

import { getConfig } from './config.js';

/**
 * Log levels in order of severity
 */
const LOG_LEVELS = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3
};

/**
 * Logger class for structured logging with correlation IDs
 */
export class Logger {
  constructor(context = {}) {
    this.config = getConfig();
    this.context = {
      service: 'codebuild-throttling-solution',
      stage: this.config.stage,
      region: this.config.region,
      functionName: this.config.functionName,
      ...context
    };
    this.logLevel = LOG_LEVELS[this.config.logLevel] || LOG_LEVELS.info;
  }

  /**
   * Create a child logger with additional context
   * @param {Object} additionalContext - Additional context to merge
   * @returns {Logger} New logger instance with merged context
   */
  child(additionalContext) {
    return new Logger({
      ...this.context,
      ...additionalContext
    });
  }

  /**
   * Log error message with structured format
   * @param {string} message - Log message
   * @param {Object} metadata - Additional metadata
   * @param {Error} error - Optional error object
   */
  error(message, metadata = {}, error = null) {
    if (this.logLevel >= LOG_LEVELS.error) {
      this._log('error', message, metadata, error);
    }
  }

  /**
   * Log warning message with structured format
   * @param {string} message - Log message
   * @param {Object} metadata - Additional metadata
   */
  warn(message, metadata = {}) {
    if (this.logLevel >= LOG_LEVELS.warn) {
      this._log('warn', message, metadata);
    }
  }

  /**
   * Log info message with structured format
   * @param {string} message - Log message
   * @param {Object} metadata - Additional metadata
   */
  info(message, metadata = {}) {
    if (this.logLevel >= LOG_LEVELS.info) {
      this._log('info', message, metadata);
    }
  }

  /**
   * Log debug message with structured format
   * @param {string} message - Log message
   * @param {Object} metadata - Additional metadata
   */
  debug(message, metadata = {}) {
    if (this.logLevel >= LOG_LEVELS.debug) {
      this._log('debug', message, metadata);
    }
  }

  /**
   * Log request processing with correlation ID
   * @param {string} requestId - Request ID for tracking
   * @param {string} correlationId - Correlation ID for tracking
   * @param {string} operation - Operation being performed
   * @param {Object} metadata - Additional metadata
   */
  logRequestProcessing(requestId, correlationId, operation, metadata = {}) {
    this.info('Request processing started', {
      requestId,
      correlationId,
      operation,
      timestamp: new Date().toISOString(),
      ...metadata
    });
  }

  /**
   * Log request completion with correlation ID
   * @param {string} requestId - Request ID for tracking
   * @param {string} correlationId - Correlation ID for tracking
   * @param {string} operation - Operation that was performed
   * @param {string} status - Completion status (success/failure)
   * @param {number} duration - Duration in milliseconds
   * @param {Object} metadata - Additional metadata
   */
  logRequestCompletion(requestId, correlationId, operation, status, duration, metadata = {}) {
    this.info('Request processing completed', {
      requestId,
      correlationId,
      operation,
      status,
      duration,
      timestamp: new Date().toISOString(),
      ...metadata
    });
  }

  /**
   * Log error with correlation ID for error tracking
   * @param {string} requestId - Request ID for tracking
   * @param {string} correlationId - Correlation ID for tracking
   * @param {string} operation - Operation that failed
   * @param {Error} error - Error object
   * @param {Object} metadata - Additional metadata
   */
  logErrorWithCorrelation(requestId, correlationId, operation, error, metadata = {}) {
    this.error('Operation failed with error', {
      requestId,
      correlationId,
      operation,
      errorName: error.name,
      errorMessage: error.message,
      errorStack: error.stack,
      timestamp: new Date().toISOString(),
      ...metadata
    }, error);
  }

  /**
   * Log throttling event for metrics
   * @param {string} correlationId - Correlation ID for tracking
   * @param {string} service - Service that was throttled
   * @param {number} attemptNumber - Retry attempt number
   * @param {number} delayMs - Delay before retry
   * @param {Object} metadata - Additional metadata
   */
  logThrottlingEvent(correlationId, service, attemptNumber, delayMs, metadata = {}) {
    this.warn('Throttling detected, implementing backoff', {
      correlationId,
      service,
      attemptNumber,
      delayMs,
      timestamp: new Date().toISOString(),
      ...metadata
    });
  }

  /**
   * Log queue operation for metrics
   * @param {string} correlationId - Correlation ID for tracking
   * @param {string} operation - Queue operation (enqueue/dequeue/process)
   * @param {string} queueName - Queue name
   * @param {number} queueDepth - Current queue depth
   * @param {Object} metadata - Additional metadata
   */
  logQueueOperation(correlationId, operation, queueName, queueDepth, metadata = {}) {
    this.info('Queue operation performed', {
      correlationId,
      operation,
      queueName,
      queueDepth,
      timestamp: new Date().toISOString(),
      ...metadata
    });
  }

  /**
   * Log build completion for metrics
   * @param {string} buildId - Build ID
   * @param {string} correlationId - Correlation ID for tracking
   * @param {string} projectName - Project name
   * @param {string} buildStatus - Build status (SUCCEEDED/FAILED/STOPPED)
   * @param {number} duration - Build duration in milliseconds
   * @param {Object} metadata - Additional metadata
   */
  logBuildCompletion(buildId, correlationId, projectName, buildStatus, duration, metadata = {}) {
    this.info('Build completed', {
      buildId,
      correlationId,
      projectName,
      buildStatus,
      duration,
      timestamp: new Date().toISOString(),
      ...metadata
    });
  }

  /**
   * Internal logging method with structured format
   * @param {string} level - Log level
   * @param {string} message - Log message
   * @param {Object} metadata - Additional metadata
   * @param {Error} error - Optional error object
   * @private
   */
  _log(level, message, metadata = {}, error = null) {
    const logEntry = {
      timestamp: new Date().toISOString(),
      level: level.toUpperCase(),
      message,
      ...this.context,
      ...metadata
    };

    // Add error details if provided
    if (error) {
      logEntry.error = {
        name: error.name,
        message: error.message,
        stack: error.stack
      };
    }

    // Output as JSON for CloudWatch structured logging
    console.log(JSON.stringify(logEntry));
  }
}

/**
 * Create a logger instance with Lambda context
 * @param {Object} lambdaContext - AWS Lambda context object
 * @returns {Logger} Logger instance with Lambda context
 */
export function createLambdaLogger(lambdaContext) {
  return new Logger({
    requestId: lambdaContext?.awsRequestId || 'unknown',
    functionName: lambdaContext?.functionName || 'unknown',
    functionVersion: lambdaContext?.functionVersion || 'unknown',
    memoryLimitInMB: lambdaContext?.memoryLimitInMB || 0,
    remainingTimeInMS: lambdaContext?.getRemainingTimeInMS ? lambdaContext.getRemainingTimeInMS() : 0
  });
}

/**
 * Create a logger instance with correlation ID
 * @param {string} correlationId - Correlation ID for request tracking
 * @param {Object} additionalContext - Additional context
 * @returns {Logger} Logger instance with correlation ID
 */
export function createCorrelationLogger(correlationId, additionalContext = {}) {
  return new Logger({
    correlationId,
    ...additionalContext
  });
}

// Export default logger instance
export const logger = new Logger();

// Export for testing
export default {
  Logger,
  createLambdaLogger,
  createCorrelationLogger,
  logger
};