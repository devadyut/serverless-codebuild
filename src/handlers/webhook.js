/**
 * Webhook Lambda Handler
 * Handles EventBridge events for build completion notifications
 * Delivers webhook notifications to GitHub Actions with retry logic
 */

import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { DynamoDBClient, PutItemCommand, GetItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { getConfig, validateConfig } from '../lib/config.js';
import { createLambdaLogger, createCorrelationLogger } from '../lib/logger.js';
// Removed metrics import - using simple debug logging

/**
 * Webhook notification schema
 */
export const webhookNotificationSchema = {
  buildId: 'string',
  projectName: 'string',
  buildStatus: 'string',
  startTime: 'string',
  endTime: 'string',
  correlationId: 'string',
  webhookUrl: 'string',
  logs: 'string'
};

/**
 * Webhook handler class for processing EventBridge events
 */
class WebhookHandler {
  constructor() {
    this.config = getConfig();
    this.eventBridgeClient = new EventBridgeClient({ region: this.config.region });
    this.dynamoClient = new DynamoDBClient({ region: this.config.region });
    // Removed metrics - using simple debug logging
    
    // Validate configuration
    const configErrors = validateConfig(this.config);
    if (configErrors.length > 0) {
      throw new Error(`Configuration validation failed: ${configErrors.join(', ')}`);
    }
  }

  /**
   * Process EventBridge event for build completion
   * @param {Object} eventBridgeEvent - EventBridge event
   * @returns {Object} Processing result
   */
  async processEvent(eventBridgeEvent, context) {
    const logger = createLambdaLogger(context);
    const startTime = Date.now();
    
    logger.info('Processing EventBridge event', {
      source: eventBridgeEvent.source,
      detailType: eventBridgeEvent['detail-type'],
      eventId: eventBridgeEvent.id
    });

    try {
      const eventDetail = eventBridgeEvent.detail;
      const buildId = eventDetail.buildId;
      const correlationId = eventDetail.correlationId;
      
      const correlationLogger = createCorrelationLogger(correlationId, { 
        eventId: eventBridgeEvent.id,
        buildId 
      });

      // Store event locally for resilience
      await this._storeEventLocally(eventBridgeEvent);

      // Process based on event type
      let result;
      switch (eventBridgeEvent['detail-type']) {
        case 'Build Complete':
        case 'Build Failed':
        case 'Build Stopped':
          result = await this._handleBuildCompletionEvent(eventDetail);
          break;
        
        case 'Build Started':
          result = await this._handleBuildStartedEvent(eventDetail);
          break;
        
        default:
          correlationLogger.warn('Unknown event type', {
            detailType: eventBridgeEvent['detail-type']
          });
          result = { status: 'ignored', reason: 'unknown_event_type' };
      }
      
      // Log successful completion
      const duration = Date.now() - startTime;
      correlationLogger.logRequestCompletion(eventBridgeEvent.id, correlationId, 'webhook_processing', 'success', duration);
      
      // Debug logging for Lambda execution
      console.log('Webhook Lambda execution completed', {
        correlationId,
        functionName: context.functionName,
        duration,
        remainingTime: context.getRemainingTimeInMS ? context.getRemainingTimeInMS() : 'unknown'
      });
      
      return result;

    } catch (error) {
      const correlationId = eventBridgeEvent.detail?.correlationId || eventBridgeEvent.id;
      const correlationLogger = createCorrelationLogger(correlationId, { eventId: eventBridgeEvent.id });
      
      correlationLogger.logErrorWithCorrelation(eventBridgeEvent.id, correlationId, 'webhook_processing', error);
      
      // Debug logging for webhook processing error
      console.error('Webhook processing failed', {
        correlationId,
        eventId: eventBridgeEvent.id,
        error: error.name,
        message: error.message
      });
      
      // Store failed event for retry
      await this._storeFailedEvent(eventBridgeEvent, error);
      throw error;
    }
  }

  /**
   * Handle build completion events (success, failure, stopped)
   * @param {Object} eventDetail - Event detail from EventBridge
   * @returns {Object} Processing result
   * @private
   */
  async _handleBuildCompletionEvent(eventDetail) {
    const { buildId, projectName, buildStatus, correlationId } = eventDetail;
    
    console.log('Handling build completion event', {
      buildId,
      projectName,
      buildStatus,
      correlationId
    });

    // Format webhook notification
    const webhookPayload = this._formatWebhookPayload(eventDetail);
    
    // Determine webhook URL (this would typically come from the original request)
    const webhookUrl = await this._getWebhookUrl(correlationId);
    
    if (webhookUrl) {
      // Deliver webhook notification with retry logic
      const deliveryResult = await this._deliverWebhookWithRetry(webhookUrl, webhookPayload, correlationId);
      
      console.log('Webhook delivery completed', {
        buildId,
        correlationId,
        webhookUrl,
        deliveryStatus: deliveryResult.status
      });
      
      return {
        status: 'success',
        buildId,
        correlationId,
        webhookDelivered: deliveryResult.success,
        deliveryAttempts: deliveryResult.attempts
      };
    } else {
      console.log('No webhook URL configured for build', {
        buildId,
        correlationId
      });
      
      return {
        status: 'success',
        buildId,
        correlationId,
        webhookDelivered: false,
        reason: 'no_webhook_configured'
      };
    }
  }

  /**
   * Handle build started events
   * @param {Object} eventDetail - Event detail from EventBridge
   * @returns {Object} Processing result
   * @private
   */
  async _handleBuildStartedEvent(eventDetail) {
    const { buildId, projectName, correlationId } = eventDetail;
    
    console.log('Handling build started event', {
      buildId,
      projectName,
      correlationId
    });

    // Store build tracking information
    await this._storeBuildTracking(eventDetail);
    
    return {
      status: 'success',
      buildId,
      correlationId,
      action: 'build_tracking_stored'
    };
  }

  /**
   * Format webhook payload for GitHub Actions compatibility
   * @param {Object} eventDetail - Event detail
   * @returns {Object} Formatted webhook payload
   * @private
   */
  _formatWebhookPayload(eventDetail) {
    const {
      buildId,
      projectName,
      buildStatus,
      startTime,
      endTime,
      correlationId,
      logs,
      sourceVersion,
      environmentVariables
    } = eventDetail;

    // Format for GitHub Actions webhook compatibility
    return {
      action: 'completed',
      build: {
        id: buildId,
        project_name: projectName,
        status: buildStatus.toLowerCase(), // GitHub expects lowercase
        start_time: startTime,
        end_time: endTime,
        source_version: sourceVersion,
        environment_variables: environmentVariables,
        logs_url: logs
      },
      correlation_id: correlationId,
      timestamp: new Date().toISOString(),
      source: 'codebuild-throttling-solution'
    };
  }

  /**
   * Get webhook URL for correlation ID
   * @param {string} correlationId - Correlation ID
   * @returns {string|null} Webhook URL or null if not found
   * @private
   */
  async _getWebhookUrl(correlationId) {
    // In a real implementation, this would look up the webhook URL
    // from the original request stored in DynamoDB or another data store
    
    // For now, return a placeholder or environment variable
    const defaultWebhookUrl = process.env.DEFAULT_WEBHOOK_URL;
    
    if (defaultWebhookUrl) {
      console.log('Using default webhook URL', {
        correlationId,
        webhookUrl: defaultWebhookUrl
      });
      return defaultWebhookUrl;
    }

    // Try to get from stored build tracking
    try {
      const buildTracking = await this._getBuildTracking(correlationId);
      return buildTracking?.webhookUrl || null;
    } catch (error) {
      console.warn('Failed to get webhook URL from build tracking', {
        correlationId,
        error: error.message
      });
      return null;
    }
  }

  /**
   * Deliver webhook notification with retry logic
   * @param {string} webhookUrl - Webhook URL
   * @param {Object} payload - Webhook payload
   * @param {string} correlationId - Correlation ID
   * @returns {Object} Delivery result
   * @private
   */
  async _deliverWebhookWithRetry(webhookUrl, payload, correlationId) {
    const maxAttempts = 3;
    const baseDelayMs = 1000;
    let lastError;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        console.log('Attempting webhook delivery', {
          attempt,
          maxAttempts,
          webhookUrl,
          correlationId
        });

        const response = await fetch(webhookUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'CodeBuild-Throttling-Solution/1.0',
            'X-Correlation-ID': correlationId
          },
          body: JSON.stringify(payload),
          timeout: 10000 // 10 second timeout
        });

        if (response.ok) {
          console.log('Webhook delivered successfully', {
            attempt,
            webhookUrl,
            correlationId,
            statusCode: response.status
          });
          
          return {
            success: true,
            status: 'delivered',
            attempts: attempt,
            statusCode: response.status
          };
        } else {
          throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

      } catch (error) {
        lastError = error;
        console.warn('Webhook delivery attempt failed', {
          attempt,
          maxAttempts,
          webhookUrl,
          correlationId,
          error: error.message
        });

        // Wait before retry (exponential backoff)
        if (attempt < maxAttempts) {
          const delayMs = baseDelayMs * Math.pow(2, attempt - 1);
          await new Promise(resolve => setTimeout(resolve, delayMs));
        }
      }
    }

    console.error('All webhook delivery attempts failed', {
      maxAttempts,
      webhookUrl,
      correlationId,
      lastError: lastError.message
    });

    return {
      success: false,
      status: 'failed',
      attempts: maxAttempts,
      error: lastError.message
    };
  }

  /**
   * Store event locally for EventBridge outages
   * @param {Object} event - EventBridge event
   * @private
   */
  async _storeEventLocally(event) {
    if (!this.config.localEventTableName) {
      console.warn('No local event table configured, skipping local storage');
      return;
    }

    try {
      const item = {
        eventId: { S: event.id },
        eventTime: { S: event.time },
        source: { S: event.source },
        detailType: { S: event['detail-type'] },
        detail: { S: JSON.stringify(event.detail) },
        processed: { BOOL: false },
        createdAt: { S: new Date().toISOString() },
        ttl: { N: Math.floor(Date.now() / 1000) + (7 * 24 * 60 * 60) } // 7 days TTL
      };

      const command = new PutItemCommand({
        TableName: this.config.localEventTableName,
        Item: item,
        ConditionExpression: 'attribute_not_exists(eventId)'
      });

      await this.dynamoClient.send(command);
      
      console.log('Event stored locally', {
        eventId: event.id,
        tableName: this.config.localEventTableName
      });

    } catch (error) {
      if (error.name === 'ConditionalCheckFailedException') {
        console.log('Event already stored locally', { eventId: event.id });
      } else {
        console.error('Failed to store event locally', {
          eventId: event.id,
          error: error.message
        });
      }
    }
  }

  /**
   * Store failed event for retry
   * @param {Object} event - EventBridge event
   * @param {Error} error - Processing error
   * @private
   */
  async _storeFailedEvent(event, error) {
    if (!this.config.failedEventTableName) {
      console.warn('No failed event table configured, skipping failed event storage');
      return;
    }

    try {
      const item = {
        eventId: { S: event.id },
        eventTime: { S: event.time },
        source: { S: event.source },
        detailType: { S: event['detail-type'] },
        detail: { S: JSON.stringify(event.detail) },
        error: { S: JSON.stringify({ name: error.name, message: error.message }) },
        retryCount: { N: '0' },
        failedAt: { S: new Date().toISOString() },
        ttl: { N: Math.floor(Date.now() / 1000) + (30 * 24 * 60 * 60) } // 30 days TTL
      };

      const command = new PutItemCommand({
        TableName: this.config.failedEventTableName,
        Item: item
      });

      await this.dynamoClient.send(command);
      
      console.log('Failed event stored for retry', {
        eventId: event.id,
        tableName: this.config.failedEventTableName
      });

    } catch (storeError) {
      console.error('Failed to store failed event', {
        eventId: event.id,
        originalError: error.message,
        storeError: storeError.message
      });
    }
  }

  /**
   * Store build tracking information
   * @param {Object} eventDetail - Event detail
   * @private
   */
  async _storeBuildTracking(eventDetail) {
    if (!this.config.buildTrackingTableName) {
      console.warn('No build tracking table configured, skipping build tracking storage');
      return;
    }

    try {
      const item = {
        correlationId: { S: eventDetail.correlationId },
        buildId: { S: eventDetail.buildId },
        projectName: { S: eventDetail.projectName },
        buildStatus: { S: eventDetail.buildStatus },
        startTime: { S: eventDetail.startTime },
        sourceVersion: { S: eventDetail.sourceVersion || '' },
        environmentVariables: { S: JSON.stringify(eventDetail.environmentVariables || {}) },
        createdAt: { S: new Date().toISOString() },
        ttl: { N: Math.floor(Date.now() / 1000) + (30 * 24 * 60 * 60) } // 30 days TTL
      };

      const command = new PutItemCommand({
        TableName: this.config.buildTrackingTableName,
        Item: item
      });

      await this.dynamoClient.send(command);
      
      console.log('Build tracking stored', {
        correlationId: eventDetail.correlationId,
        buildId: eventDetail.buildId,
        tableName: this.config.buildTrackingTableName
      });

    } catch (error) {
      console.error('Failed to store build tracking', {
        correlationId: eventDetail.correlationId,
        buildId: eventDetail.buildId,
        error: error.message
      });
    }
  }

  /**
   * Get build tracking information
   * @param {string} correlationId - Correlation ID
   * @returns {Object|null} Build tracking data or null
   * @private
   */
  async _getBuildTracking(correlationId) {
    if (!this.config.buildTrackingTableName) {
      return null;
    }

    try {
      const command = new GetItemCommand({
        TableName: this.config.buildTrackingTableName,
        Key: {
          correlationId: { S: correlationId }
        }
      });

      const response = await this.dynamoClient.send(command);
      
      if (response.Item) {
        return {
          correlationId: response.Item.correlationId?.S,
          buildId: response.Item.buildId?.S,
          projectName: response.Item.projectName?.S,
          buildStatus: response.Item.buildStatus?.S,
          startTime: response.Item.startTime?.S,
          webhookUrl: response.Item.webhookUrl?.S
        };
      }

      return null;

    } catch (error) {
      console.error('Failed to get build tracking', {
        correlationId,
        error: error.message
      });
      return null;
    }
  }
}

/**
 * Lambda handler function for EventBridge events
 * @param {Object} event - EventBridge event
 * @param {Object} context - Lambda context
 * @returns {Object} Processing result
 */
export const handler = async (event, context) => {
  const logger = createLambdaLogger(context);
  const startTime = Date.now();
  
  logger.info('Webhook Lambda invoked', {
    eventSource: event.source,
    eventDetailType: event['detail-type']
  });

  try {
    const webhookHandler = new WebhookHandler();
    const result = await webhookHandler.processEvent(event, context);
    
    const duration = Date.now() - startTime;
    logger.info('Webhook handler completed successfully', {
      result,
      duration
    });
    
    return result;
    
  } catch (error) {
    const correlationId = event.detail?.correlationId || context.awsRequestId;
    logger.logErrorWithCorrelation(context.awsRequestId, correlationId, 'lambda_handler', error);
    
    // Debug logging for handler error
    console.error('Webhook Lambda handler failed', {
      requestId: context.awsRequestId,
      correlationId,
      error: error.name,
      message: error.message
    });
    
    throw error;
  }
};

// Export for testing
export { WebhookHandler };