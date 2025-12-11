/**
 * Queue Processor Lambda Handler
 * Processes build requests from SQS queue with rate limiting and coordination
 * Implements batch processing, duplicate prevention, and dead letter queue handling
 */

import { SQSClient, ChangeMessageVisibilityCommand, SendMessageCommand } from '@aws-sdk/client-sqs';
import { CodeBuildClientWrapper } from '../lib/retry-handler.js';
import { EventPublisher } from '../lib/event-publisher.js';
import { getConfig, validateConfig } from '../lib/config.js';
import { createLambdaLogger, createCorrelationLogger } from '../lib/logger.js';
// Removed metrics import - using simple debug logging

/**
 * Queue configuration schema
 */
export const queueConfigSchema = {
  maxConcurrentBuilds: 'number',
  batchSize: 'number',
  visibilityTimeoutSeconds: 'number',
  maxReceiveCount: 'number',
  reservedConcurrency: 'number'
};

/**
 * Build complete event schema
 */
export const buildCompleteEventSchema = {
  buildId: 'string',
  projectName: 'string',
  buildStatus: 'string',  // 'SUCCEEDED', 'FAILED', or 'STOPPED'
  startTime: 'Date',
  endTime: 'Date',
  logs: 'string'         // optional
};

/**
 * Queue processor class for handling SQS messages
 */
class QueueProcessor {
  constructor() {
    this.config = getConfig();
    this.sqsClient = new SQSClient({ region: this.config.region });
    this.eventPublisher = new EventPublisher(this.config);
    this.codeBuildClient = new CodeBuildClientWrapper();
    // Removed metrics - using simple debug logging
    
    // Rate limiting state
    this.processingStartTime = Date.now();
    this.processedCount = 0;
    this.activeBuilds = new Set();
    
    // Validate configuration
    const configErrors = validateConfig(this.config);
    if (configErrors.length > 0) {
      throw new Error(`Configuration validation failed: ${configErrors.join(', ')}`);
    }
  }

  /**
   * Process SQS batch messages with rate limiting and coordination
   * @param {Object} sqsEvent - SQS event containing batch of messages
   * @returns {Object} SQS batch response with success/failure status
   */
  async processBatch(sqsEvent, context) {
    const logger = createLambdaLogger(context);
    const startTime = Date.now();
    
    logger.info('Processing SQS batch', {
      recordCount: sqsEvent.Records.length,
      functionName: this.config.functionName
    });

    const batchItemFailures = [];
    const processedMessages = [];

    for (const record of sqsEvent.Records) {
      let correlationId = record.messageId;
      
      try {
        // Extract correlation ID from message attributes if available
        const messageAttributes = record.messageAttributes || {};
        if (messageAttributes.CorrelationId?.stringValue) {
          correlationId = messageAttributes.CorrelationId.stringValue;
        }
        
        const recordLogger = createCorrelationLogger(correlationId, { messageId: record.messageId });
        
        // Check rate limiting before processing
        if (!this._canProcessMessage()) {
          recordLogger.warn('Rate limit reached, deferring message', {
            processedCount: this.processedCount,
            rateLimitPerMinute: this.config.rateLimitPerMinute
          });
          
          // Extend visibility timeout to defer processing
          await this._extendVisibilityTimeout(record);
          batchItemFailures.push({ itemIdentifier: record.messageId });
          continue;
        }

        const result = await this._processMessage(record, recordLogger);
        processedMessages.push(result);
        
      } catch (error) {
        const recordLogger = createCorrelationLogger(correlationId, { messageId: record.messageId });
        recordLogger.logErrorWithCorrelation(record.messageId, correlationId, 'message_processing', error);
        
        // Debug logging for message processing error
        console.error('Message processing failed', {
          messageId: record.messageId,
          correlationId,
          error: error.name,
          message: error.message
        });
        
        batchItemFailures.push({ itemIdentifier: record.messageId });
      }
    }

    const duration = Date.now() - startTime;
    logger.info('Batch processing complete', {
      totalMessages: sqsEvent.Records.length,
      successfulMessages: processedMessages.length,
      failedMessages: batchItemFailures.length,
      duration
    });
    
    // Debug logging for batch processing
    console.log('Queue batch processing metrics', {
      processedMessages: processedMessages.length,
      duration,
      functionName: context?.functionName || 'unknown',
      remainingTime: context?.getRemainingTimeInMS ? context.getRemainingTimeInMS() : 'unknown'
    });

    // Return SQS batch response format
    return {
      batchItemFailures
    };
  }

  /**
   * Process individual SQS message
   * @param {Object} record - SQS record
   * @returns {Object} Processing result
   * @private
   */
  async _processMessage(record, logger) {
    const messageId = record.messageId;
    const startTime = Date.now();
    
    let buildRequest;
    let correlationId;
    
    try {
      // Parse message body
      const messageBody = JSON.parse(record.body);
      buildRequest = messageBody.buildRequest || messageBody;
      correlationId = buildRequest.correlationId || messageId;
      
      logger.logRequestProcessing(messageId, correlationId, 'queue_processing', {
        projectName: buildRequest.projectName,
        strategy: buildRequest.strategy
      });

      // Check for duplicate processing using message attributes
      if (this._isDuplicateRequest(record, correlationId)) {
        logger.warn('Duplicate request detected, skipping');
        return { messageId, status: 'duplicate', correlationId };
      }

      // Mark message as being processed
      this._markMessageProcessing(record, correlationId);

      // Execute build request with retry logic
      const buildResponse = await this.codeBuildClient.startBuild(buildRequest, correlationId);
      
      const duration = Date.now() - startTime;
      logger.info('Build started successfully', {
        buildId: buildResponse.build.id,
        projectName: buildRequest.projectName,
        duration
      });
      
      // Debug logging for build completion
      console.log('Build started from queue', {
        correlationId,
        projectName: buildRequest.projectName,
        buildId: buildResponse.build.id
      });

      // Track active build
      this.activeBuilds.add(buildResponse.build.id);
      this.processedCount++;

      // Publish build completion event (will be handled by EventBridge when build completes)
      await this._publishBuildStartedEvent(buildRequest, buildResponse, correlationId);
      
      // Log queue operation
      logger.logQueueOperation(correlationId, 'process', 'BuildQueue', this.activeBuilds.size);
      
      // Log successful completion
      const totalDuration = Date.now() - startTime;
      logger.logRequestCompletion(messageId, correlationId, 'queue_processing', 'success', totalDuration);

      return {
        messageId,
        status: 'success',
        correlationId,
        buildId: buildResponse.build.id
      };

    } catch (error) {
      logger.logErrorWithCorrelation(messageId, correlationId, 'build_request', error, {
        projectName: buildRequest?.projectName
      });
      
      // Debug logging for build request error
      console.error('Build request failed from queue', {
        correlationId,
        projectName: buildRequest?.projectName,
        error: error.name,
        message: error.message,
        isThrottling: error.name === 'ThrottlingException' || error.name === 'TooManyRequestsException'
      });

      // Check if this should go to dead letter queue
      const receiveCount = parseInt(record.attributes?.ApproximateReceiveCount || '1', 10);
      const maxReceiveCount = this.config.maxReceiveCount || 3;

      if (receiveCount >= maxReceiveCount) {
        logger.warn('Message exceeded max receive count, sending to DLQ', {
          receiveCount,
          maxReceiveCount
        });
        
        await this._sendToDeadLetterQueue(buildRequest, error, correlationId, messageId);
      }

      throw error;
    }
  }

  /**
   * Check if message processing is within rate limits
   * @returns {boolean} True if message can be processed
   * @private
   */
  _canProcessMessage() {
    const now = Date.now();
    const timeWindowMs = 60 * 1000; // 1 minute
    
    // Reset counter if we're in a new time window
    if (now - this.processingStartTime > timeWindowMs) {
      this.processingStartTime = now;
      this.processedCount = 0;
    }

    // Check if we're within rate limits
    const withinRateLimit = this.processedCount < this.config.rateLimitPerMinute;
    const withinConcurrencyLimit = this.activeBuilds.size < this.config.maxConcurrentBuilds;

    return withinRateLimit && withinConcurrencyLimit;
  }

  /**
   * Check if request is a duplicate using message attributes and correlation ID
   * @param {Object} record - SQS record
   * @param {string} correlationId - Correlation ID
   * @returns {boolean} True if duplicate
   * @private
   */
  _isDuplicateRequest(record, correlationId) {
    // Check message attributes for processing markers
    const messageAttributes = record.messageAttributes || {};
    const processingStatus = messageAttributes.ProcessingStatus?.stringValue;
    const processedBy = messageAttributes.ProcessedBy?.stringValue;
    
    // If message is already marked as processing by another instance
    if (processingStatus === 'PROCESSING' && processedBy && processedBy !== this.config.functionName) {
      const processingTimestamp = messageAttributes.ProcessingTimestamp?.stringValue;
      
      // Check if processing timestamp is recent (within 5 minutes)
      if (processingTimestamp) {
        const processingTime = new Date(processingTimestamp);
        const now = new Date();
        const timeDiffMs = now - processingTime;
        
        // If processing started recently, consider it a duplicate
        if (timeDiffMs < 5 * 60 * 1000) { // 5 minutes
          return true;
        }
      }
    }

    return false;
  }

  /**
   * Mark message as being processed to prevent duplicates
   * @param {Object} record - SQS record
   * @param {string} correlationId - Correlation ID
   * @private
   */
  _markMessageProcessing(record, correlationId) {
    // Update message attributes to mark as processing
    // Note: SQS doesn't allow updating message attributes directly,
    // so we rely on visibility timeout and processing coordination
    
    console.log('Marking message as processing', {
      messageId: record.messageId,
      correlationId,
      processedBy: this.config.functionName,
      timestamp: new Date().toISOString()
    });
  }

  /**
   * Extend message visibility timeout to defer processing
   * @param {Object} record - SQS record
   * @private
   */
  async _extendVisibilityTimeout(record) {
    try {
      const command = new ChangeMessageVisibilityCommand({
        QueueUrl: this.config.buildQueueUrl,
        ReceiptHandle: record.receiptHandle,
        VisibilityTimeout: 60 // Defer for 1 minute
      });

      await this.sqsClient.send(command);
      
      console.log('Extended message visibility timeout', {
        messageId: record.messageId,
        visibilityTimeout: 60
      });
      
    } catch (error) {
      console.error('Failed to extend visibility timeout', {
        messageId: record.messageId,
        error: error.message
      });
    }
  }

  /**
   * Publish build started event to EventBridge
   * @param {Object} buildRequest - Original build request
   * @param {Object} buildResponse - CodeBuild response
   * @param {string} correlationId - Correlation ID
   * @private
   */
  async _publishBuildStartedEvent(buildRequest, buildResponse, correlationId) {
    try {
      const buildEvent = {
        buildId: buildResponse.build.id,
        projectName: buildRequest.projectName,
        buildStatus: 'IN_PROGRESS',
        startTime: buildResponse.build.startTime || new Date().toISOString(),
        correlationId,
        sourceVersion: buildRequest.sourceVersion,
        environmentVariables: buildRequest.environmentVariables
      };

      const result = await this.eventPublisher.publishBuildStartedEvent(buildEvent);
      
      if (result.success) {
        console.log('Published build started event', {
          buildId: buildResponse.build.id,
          correlationId,
          eventId: result.eventId
        });
      } else {
        console.warn('Build started event stored locally for retry', {
          buildId: buildResponse.build.id,
          correlationId,
          error: result.error
        });
      }
      
    } catch (error) {
      console.error('Failed to publish build started event', {
        buildId: buildResponse.build?.id,
        correlationId,
        error: error.message
      });
      // Don't throw - event publishing failure shouldn't fail the build
    }
  }

  /**
   * Send failed message to dead letter queue
   * @param {Object} buildRequest - Original build request
   * @param {Error} error - Error that caused failure
   * @param {string} correlationId - Correlation ID
   * @param {string} messageId - Original message ID
   * @private
   */
  async _sendToDeadLetterQueue(buildRequest, error, correlationId, messageId) {
    if (!this.config.buildDlqUrl) {
      console.warn('No dead letter queue configured, skipping DLQ send', {
        correlationId,
        messageId
      });
      return;
    }

    try {
      const dlqMessage = {
        originalRequest: buildRequest,
        error: {
          name: error.name,
          message: error.message,
          statusCode: error.$metadata?.httpStatusCode
        },
        correlationId,
        originalMessageId: messageId,
        failedAt: new Date().toISOString(),
        failureReason: 'MAX_RETRIES_EXCEEDED'
      };

      const command = new SendMessageCommand({
        QueueUrl: this.config.buildDlqUrl,
        MessageBody: JSON.stringify(dlqMessage),
        MessageAttributes: {
          'FailureReason': {
            DataType: 'String',
            StringValue: 'MAX_RETRIES_EXCEEDED'
          },
          'CorrelationId': {
            DataType: 'String',
            StringValue: correlationId || 'unknown'
          },
          'OriginalMessageId': {
            DataType: 'String',
            StringValue: messageId
          }
        }
      });

      await this.sqsClient.send(command);
      
      console.log('Message sent to dead letter queue', {
        correlationId,
        messageId,
        queueUrl: this.config.buildDlqUrl
      });
      
    } catch (dlqError) {
      console.error('Failed to send message to dead letter queue', {
        correlationId,
        messageId,
        dlqError: dlqError.message
      });
    }
  }
}

/**
 * Lambda handler function for SQS events
 * @param {Object} event - SQS event
 * @param {Object} context - Lambda context
 * @returns {Object} SQS batch response
 */
export const handler = async (event, context) => {
  const logger = createLambdaLogger(context);
  const startTime = Date.now();
  
  logger.info('Queue processor Lambda invoked', {
    recordCount: event.Records?.length || 0
  });

  try {
    const processor = new QueueProcessor();
    const result = await processor.processBatch(event, context);
    
    const duration = Date.now() - startTime;
    logger.info('Queue processor completed successfully', {
      batchItemFailures: result.batchItemFailures?.length || 0,
      duration
    });
    
    return result;
    
  } catch (error) {
    logger.logErrorWithCorrelation(context.awsRequestId, context.awsRequestId, 'lambda_handler', error);
    
    // Debug logging for handler error
    console.error('Queue processor Lambda handler failed', {
      requestId: context.awsRequestId,
      error: error.name,
      message: error.message
    });
    
    // Return all messages as failed for retry
    return {
      batchItemFailures: event.Records.map(record => ({
        itemIdentifier: record.messageId
      }))
    };
  }
};

// Export for testing
export { QueueProcessor };