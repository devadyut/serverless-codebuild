/**
 * RetryHandler - Implements exponential backoff retry logic for CodeBuild API calls
 * Handles throttling responses with configurable retry parameters and dead letter queue integration
 */

import { CodeBuildClient, StartBuildCommand, BatchGetBuildsCommand, StopBuildCommand } from '@aws-sdk/client-codebuild';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { getConfig } from './config.js';
import { createCorrelationLogger } from './logger.js';
// Removed metrics import - using simple debug logging

/**
 * RetryConfig schema for configuring retry behavior
 */
export const retryConfigSchema = {
  maxAttempts: 'number',
  baseDelayMs: 'number',
  maxDelayMs: 'number',
  jitterFactor: 'number',
  retryableStatusCodes: 'array'  // array of numbers
};

/**
 * Default retry configuration
 */
const DEFAULT_RETRY_CONFIG = {
  maxAttempts: 5,
  baseDelayMs: 1000,      // 1 second
  maxDelayMs: 300000,     // 5 minutes (300 seconds)
  jitterFactor: 0.1,
  retryableStatusCodes: [429, 500, 502, 503, 504]
};

/**
 * RetryHandler class for handling CodeBuild API calls with exponential backoff
 */
export class RetryHandler {
  constructor(config = {}) {
    this.config = { ...DEFAULT_RETRY_CONFIG, ...config };
    this.codeBuildClient = new CodeBuildClient({ 
      region: getConfig().region,
      maxAttempts: 1 // Disable SDK retry, we handle it ourselves
    });
    this.sqsClient = new SQSClient({ region: getConfig().region });
    this.systemConfig = getConfig();
  }

  /**
   * Execute a CodeBuild request with retry logic
   * @param {Object} request - CodeBuild request object
   * @param {string} correlationId - Correlation ID for tracking
   * @returns {Promise<Object>} CodeBuild response
   */
  async executeWithRetry(request, correlationId = null) {
    const logger = createCorrelationLogger(correlationId || 'unknown', { projectName: request.projectName });
    let lastError = null;
    let attemptNumber = 0;
    const startTime = Date.now();

    while (attemptNumber < this.config.maxAttempts) {
      attemptNumber++;
      
      try {
        logger.info(`Retry attempt ${attemptNumber}/${this.config.maxAttempts}`, {
          attempt: attemptNumber
        });

        const response = await this._executeCodeBuildRequest(request);
        
        const duration = Date.now() - startTime;
        logger.info('Request succeeded after retries', {
          attempt: attemptNumber,
          buildId: response.build?.id,
          totalDuration: duration
        });
        
        // Debug logging for retry success
        console.log('Retry succeeded', {
          correlationId,
          attemptNumber,
          totalAttempts: this.config.maxAttempts,
          buildId: response.build?.id
        });

        return response;
      } catch (error) {
        lastError = error;
        
        logger.warn('Retry attempt failed', {
          attempt: attemptNumber,
          error: error.message,
          statusCode: error.$metadata?.httpStatusCode
        });
        
        // Debug logging for throttling
        if (error.name === 'ThrottlingException' || error.name === 'TooManyRequestsException') {
          console.log('Throttling detected during retry', {
            correlationId,
            attemptNumber,
            service: 'CodeBuild',
            error: error.name
          });
          logger.logThrottlingEvent(correlationId, 'CodeBuild', attemptNumber, 0);
        }

        // Check if error is retryable
        if (!this.shouldRetry(error)) {
          logger.error('Error is not retryable, failing immediately', {
            error: error.message
          });
          
          // Debug logging for non-retryable error
          console.error('Non-retryable error encountered', {
            correlationId,
            attemptNumber,
            error: error.name,
            message: error.message
          });
          throw error;
        }

        // If this was the last attempt, don't wait
        if (attemptNumber >= this.config.maxAttempts) {
          break;
        }

        // Calculate and apply backoff delay
        const delayMs = this.calculateBackoff(attemptNumber);
        logger.info(`Applying exponential backoff before retry ${attemptNumber + 1}`, {
          delayMs
        });
        
        logger.logThrottlingEvent(correlationId, 'CodeBuild', attemptNumber, delayMs);

        await this._sleep(delayMs);
      }
    }

    // All retries exhausted, handle failure
    const totalDuration = Date.now() - startTime;
    logger.error('All retry attempts exhausted', {
      maxAttempts: this.config.maxAttempts,
      totalDuration,
      lastError: lastError.message
    });
    
    // Debug logging for retry failure
    console.error('All retry attempts failed', {
      correlationId,
      maxAttempts: this.config.maxAttempts,
      totalDuration,
      lastError: lastError.name
    });
    
    await this._handleMaxRetriesExceeded(request, lastError, correlationId, logger);
    throw lastError;
  }

  /**
   * Calculate exponential backoff delay with jitter
   * @param {number} attemptNumber - Current attempt number (1-based)
   * @returns {number} Delay in milliseconds
   */
  calculateBackoff(attemptNumber) {
    // Exponential backoff: baseDelay * (2 ^ (attempt - 1))
    const exponentialDelay = this.config.baseDelayMs * Math.pow(2, attemptNumber - 1);
    
    // Apply jitter: random variance of ±jitterFactor
    const jitterRange = exponentialDelay * this.config.jitterFactor;
    const jitter = (Math.random() - 0.5) * 2 * jitterRange;
    const delayWithJitter = exponentialDelay + jitter;
    
    // Ensure delay is within bounds (1 second to maxDelayMs)
    const boundedDelay = Math.max(1000, Math.min(delayWithJitter, this.config.maxDelayMs));
    
    return Math.floor(boundedDelay);
  }

  /**
   * Determine if an error should trigger a retry
   * @param {Error} error - The error to check
   * @returns {boolean} True if the error is retryable
   */
  shouldRetry(error) {
    // Check for throttling errors
    if (error.name === 'ThrottlingException' || error.name === 'TooManyRequestsException') {
      return true;
    }

    // Check HTTP status codes
    const statusCode = error.$metadata?.httpStatusCode;
    if (statusCode && this.config.retryableStatusCodes.includes(statusCode)) {
      return true;
    }

    // Check for specific AWS error codes
    const retryableErrorCodes = [
      'ServiceUnavailableException',
      'InternalServerErrorException',
      'RequestTimeoutException',
      'NetworkingError',
      'TimeoutError'
    ];

    return retryableErrorCodes.includes(error.name);
  }

  /**
   * Execute the actual CodeBuild request
   * @param {Object} request - CodeBuild request parameters
   * @returns {Promise<Object>} CodeBuild response
   * @private
   */
  async _executeCodeBuildRequest(request) {
    // Preserve original request parameters
    const command = new StartBuildCommand({
      projectName: request.projectName,
      sourceVersion: request.sourceVersion,
      environmentVariablesOverride: request.environmentVariables ? 
        Object.entries(request.environmentVariables).map(([name, value]) => ({
          name,
          value: String(value),
          type: 'PLAINTEXT'
        })) : undefined,
      buildspecOverride: request.buildspec,
      timeoutInMinutesOverride: request.timeoutInMinutes,
      queuedTimeoutInMinutesOverride: request.queuedTimeoutInMinutes
    });

    const response = await this.codeBuildClient.send(command);
    return response;
  }

  /**
   * Handle the case when maximum retry attempts are exceeded
   * @param {Object} request - Original request
   * @param {Error} lastError - The last error encountered
   * @param {string} correlationId - Correlation ID for tracking
   * @private
   */
  async _handleMaxRetriesExceeded(request, lastError, correlationId, logger) {
    logger.error('Maximum retry attempts exceeded', {
      projectName: request.projectName,
      maxAttempts: this.config.maxAttempts,
      lastError: lastError.message
    });

    // Send to dead letter queue if configured
    if (this.systemConfig.buildDlqUrl) {
      try {
        await this._sendToDeadLetterQueue(request, lastError, correlationId, logger);
      } catch (dlqError) {
        logger.error('Failed to send message to dead letter queue', {
          dlqError: dlqError.message
        });
      }
    }
  }

  /**
   * Send failed request to dead letter queue
   * @param {Object} request - Original request
   * @param {Error} error - The error that caused the failure
   * @param {string} correlationId - Correlation ID for tracking
   * @private
   */
  async _sendToDeadLetterQueue(request, error, correlationId, logger) {
    const dlqMessage = {
      originalRequest: request,
      error: {
        name: error.name,
        message: error.message,
        statusCode: error.$metadata?.httpStatusCode
      },
      correlationId,
      failedAt: new Date().toISOString(),
      retryAttempts: this.config.maxAttempts
    };

    const command = new SendMessageCommand({
      QueueUrl: this.systemConfig.buildDlqUrl,
      MessageBody: JSON.stringify(dlqMessage),
      MessageAttributes: {
        'FailureReason': {
          DataType: 'String',
          StringValue: error.name
        },
        'CorrelationId': {
          DataType: 'String',
          StringValue: correlationId || 'unknown'
        }
      }
    });

    await this.sqsClient.send(command);
    
    logger.info('Message sent to dead letter queue', {
      queueUrl: this.systemConfig.buildDlqUrl
    });
    
    // Log queue operation
    logger.logQueueOperation(correlationId, 'dead_letter', 'BuildDLQ', 1);
  }

  /**
   * Sleep for specified milliseconds
   * @param {number} ms - Milliseconds to sleep
   * @returns {Promise<void>}
   * @private
   */
  _sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

/**
 * CodeBuild client wrapper with retry logic
 */
export class CodeBuildClientWrapper {
  constructor(retryConfig = {}) {
    this.retryHandler = new RetryHandler(retryConfig);
  }

  /**
   * Start a build with retry logic
   * @param {Object} buildRequest - Build request parameters
   * @param {string} correlationId - Correlation ID for tracking
   * @returns {Promise<Object>} Build response
   */
  async startBuild(buildRequest, correlationId = null) {
    return await this.retryHandler.executeWithRetry(buildRequest, correlationId);
  }

  /**
   * Get build information (no retry needed for read operations)
   * @param {string[]} buildIds - Array of build IDs
   * @returns {Promise<Object>} Build information
   */
  async getBuildInfo(buildIds) {
    const command = new BatchGetBuildsCommand({ ids: buildIds });
    return await this.retryHandler.codeBuildClient.send(command);
  }

  /**
   * Stop a build (no retry needed for stop operations)
   * @param {string} buildId - Build ID to stop
   * @returns {Promise<Object>} Stop build response
   */
  async stopBuild(buildId) {
    const command = new StopBuildCommand({ id: buildId });
    return await this.retryHandler.codeBuildClient.send(command);
  }
}

// Default exports
export default {
  RetryHandler,
  CodeBuildClientWrapper,
  retryConfigSchema
};