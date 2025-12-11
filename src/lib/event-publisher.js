/**
 * EventPublisher Class
 * Handles EventBridge integration for publishing build completion events
 * Implements local storage for EventBridge outages and retry logic
 */

import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { DynamoDBClient, PutItemCommand, ScanCommand, UpdateItemCommand, DeleteItemCommand } from '@aws-sdk/client-dynamodb';
import { getConfig } from './config.js';

/**
 * Event publisher configuration schema
 */
export const eventPublisherConfigSchema = {
  eventBusName: 'string',
  region: 'string',
  localEventTableName: 'string',
  maxRetryAttempts: 'number',
  retryDelayMs: 'number'
};

/**
 * Build event schema for EventBridge
 */
export const buildEventSchema = {
  buildId: 'string',
  projectName: 'string',
  buildStatus: 'string',
  startTime: 'string',
  endTime: 'string',
  correlationId: 'string',
  sourceVersion: 'string',
  environmentVariables: 'object',
  logs: 'string'
};

/**
 * EventPublisher class for managing EventBridge events
 */
export class EventPublisher {
  constructor(config = null) {
    this.config = config || getConfig();
    this.eventBridgeClient = new EventBridgeClient({ region: this.config.region });
    this.dynamoClient = new DynamoDBClient({ region: this.config.region });
    
    // Configuration defaults
    this.maxRetryAttempts = this.config.maxRetryAttempts || 3;
    this.retryDelayMs = this.config.retryDelayMs || 1000;
    this.eventBusName = this.config.eventBusName;
    this.localEventTableName = this.config.localEventTableName;
  }

  /**
   * Publish build completion event to EventBridge
   * @param {Object} buildEvent - Build event data
   * @returns {Promise<Object>} Publication result
   */
  async publishBuildCompletionEvent(buildEvent) {
    const { buildId, projectName, buildStatus, correlationId } = buildEvent;
    
    console.log('Publishing build completion event', {
      buildId,
      projectName,
      buildStatus,
      correlationId,
      eventBusName: this.eventBusName
    });

    try {
      // Validate event data
      this._validateBuildEvent(buildEvent);

      // Create EventBridge event
      const eventBridgeEvent = this._createEventBridgeEvent(buildEvent, 'Build Complete');

      // Attempt to publish to EventBridge
      const result = await this._publishToEventBridge(eventBridgeEvent);
      
      console.log('Build completion event published successfully', {
        buildId,
        correlationId,
        eventId: result.eventId,
        eventBusName: this.eventBusName
      });

      return {
        success: true,
        eventId: result.eventId,
        buildId,
        correlationId
      };

    } catch (error) {
      console.error('Failed to publish build completion event', {
        buildId,
        correlationId,
        error: error.message
      });

      // Store locally for retry during EventBridge outages
      await this._storeEventForRetry(buildEvent, 'Build Complete', error);
      
      return {
        success: false,
        error: error.message,
        buildId,
        correlationId,
        storedLocally: true
      };
    }
  }

  /**
   * Publish build started event to EventBridge
   * @param {Object} buildEvent - Build event data
   * @returns {Promise<Object>} Publication result
   */
  async publishBuildStartedEvent(buildEvent) {
    const { buildId, projectName, correlationId } = buildEvent;
    
    console.log('Publishing build started event', {
      buildId,
      projectName,
      correlationId,
      eventBusName: this.eventBusName
    });

    try {
      // Validate event data
      this._validateBuildEvent(buildEvent);

      // Create EventBridge event
      const eventBridgeEvent = this._createEventBridgeEvent(buildEvent, 'Build Started');

      // Attempt to publish to EventBridge
      const result = await this._publishToEventBridge(eventBridgeEvent);
      
      console.log('Build started event published successfully', {
        buildId,
        correlationId,
        eventId: result.eventId,
        eventBusName: this.eventBusName
      });

      return {
        success: true,
        eventId: result.eventId,
        buildId,
        correlationId
      };

    } catch (error) {
      console.error('Failed to publish build started event', {
        buildId,
        correlationId,
        error: error.message
      });

      // Store locally for retry during EventBridge outages
      await this._storeEventForRetry(buildEvent, 'Build Started', error);
      
      return {
        success: false,
        error: error.message,
        buildId,
        correlationId,
        storedLocally: true
      };
    }
  }

  /**
   * Publish build failed event to EventBridge
   * @param {Object} buildEvent - Build event data
   * @returns {Promise<Object>} Publication result
   */
  async publishBuildFailedEvent(buildEvent) {
    const { buildId, projectName, correlationId } = buildEvent;
    
    console.log('Publishing build failed event', {
      buildId,
      projectName,
      correlationId,
      eventBusName: this.eventBusName
    });

    try {
      // Validate event data
      this._validateBuildEvent(buildEvent);

      // Create EventBridge event
      const eventBridgeEvent = this._createEventBridgeEvent(buildEvent, 'Build Failed');

      // Attempt to publish to EventBridge
      const result = await this._publishToEventBridge(eventBridgeEvent);
      
      console.log('Build failed event published successfully', {
        buildId,
        correlationId,
        eventId: result.eventId,
        eventBusName: this.eventBusName
      });

      return {
        success: true,
        eventId: result.eventId,
        buildId,
        correlationId
      };

    } catch (error) {
      console.error('Failed to publish build failed event', {
        buildId,
        correlationId,
        error: error.message
      });

      // Store locally for retry during EventBridge outages
      await this._storeEventForRetry(buildEvent, 'Build Failed', error);
      
      return {
        success: false,
        error: error.message,
        buildId,
        correlationId,
        storedLocally: true
      };
    }
  }

  /**
   * Retry publishing stored events (for recovery after EventBridge outages)
   * @returns {Promise<Object>} Retry result
   */
  async retryStoredEvents() {
    if (!this.localEventTableName) {
      console.warn('No local event table configured, skipping retry');
      return { retriedEvents: 0, successfulRetries: 0, failedRetries: 0 };
    }

    console.log('Retrying stored events', {
      tableName: this.localEventTableName
    });

    try {
      // Get all unprocessed events
      const storedEvents = await this._getStoredEvents();
      
      console.log('Found stored events for retry', {
        eventCount: storedEvents.length
      });

      let successfulRetries = 0;
      let failedRetries = 0;

      for (const storedEvent of storedEvents) {
        try {
          // Attempt to publish the stored event
          const eventBridgeEvent = {
            Source: storedEvent.source,
            DetailType: storedEvent.detailType,
            Detail: storedEvent.detail,
            EventBusName: this.eventBusName
          };

          await this._publishToEventBridge(eventBridgeEvent);
          
          // Mark as processed and delete from local storage
          await this._deleteStoredEvent(storedEvent.eventId);
          successfulRetries++;
          
          console.log('Successfully retried stored event', {
            eventId: storedEvent.eventId,
            detailType: storedEvent.detailType
          });

        } catch (error) {
          failedRetries++;
          
          // Update retry count
          await this._updateStoredEventRetryCount(storedEvent.eventId);
          
          console.error('Failed to retry stored event', {
            eventId: storedEvent.eventId,
            detailType: storedEvent.detailType,
            error: error.message
          });
        }
      }

      console.log('Stored event retry completed', {
        totalEvents: storedEvents.length,
        successfulRetries,
        failedRetries
      });

      return {
        retriedEvents: storedEvents.length,
        successfulRetries,
        failedRetries
      };

    } catch (error) {
      console.error('Failed to retry stored events', {
        error: error.message
      });
      
      return {
        retriedEvents: 0,
        successfulRetries: 0,
        failedRetries: 0,
        error: error.message
      };
    }
  }

  /**
   * Validate build event data
   * @param {Object} buildEvent - Build event to validate
   * @private
   */
  _validateBuildEvent(buildEvent) {
    const required = ['buildId', 'projectName', 'buildStatus', 'correlationId'];
    
    for (const field of required) {
      if (!buildEvent[field]) {
        throw new Error(`Missing required field: ${field}`);
      }
    }

    // Validate build status
    const validStatuses = ['IN_PROGRESS', 'SUCCEEDED', 'FAILED', 'STOPPED'];
    if (!validStatuses.includes(buildEvent.buildStatus)) {
      throw new Error(`Invalid build status: ${buildEvent.buildStatus}`);
    }
  }

  /**
   * Create EventBridge event from build event
   * @param {Object} buildEvent - Build event data
   * @param {string} detailType - Event detail type
   * @returns {Object} EventBridge event
   * @private
   */
  _createEventBridgeEvent(buildEvent, detailType) {
    return {
      Source: 'codebuild.throttling.solution',
      DetailType: detailType,
      Detail: JSON.stringify({
        buildId: buildEvent.buildId,
        projectName: buildEvent.projectName,
        buildStatus: buildEvent.buildStatus,
        startTime: buildEvent.startTime || new Date().toISOString(),
        endTime: buildEvent.endTime,
        correlationId: buildEvent.correlationId,
        sourceVersion: buildEvent.sourceVersion,
        environmentVariables: buildEvent.environmentVariables || {},
        logs: buildEvent.logs,
        timestamp: new Date().toISOString()
      }),
      EventBusName: this.eventBusName
    };
  }

  /**
   * Publish event to EventBridge with retry logic
   * @param {Object} eventBridgeEvent - EventBridge event
   * @returns {Promise<Object>} Publication result
   * @private
   */
  async _publishToEventBridge(eventBridgeEvent) {
    let lastError;

    for (let attempt = 1; attempt <= this.maxRetryAttempts; attempt++) {
      try {
        const command = new PutEventsCommand({
          Entries: [eventBridgeEvent]
        });

        const response = await this.eventBridgeClient.send(command);
        
        // Check for failed entries
        if (response.FailedEntryCount > 0) {
          const failedEntry = response.Entries[0];
          throw new Error(`EventBridge publication failed: ${failedEntry.ErrorCode} - ${failedEntry.ErrorMessage}`);
        }

        return {
          eventId: response.Entries[0].EventId,
          attempt
        };

      } catch (error) {
        lastError = error;
        
        console.warn('EventBridge publication attempt failed', {
          attempt,
          maxAttempts: this.maxRetryAttempts,
          error: error.message
        });

        // Wait before retry (exponential backoff)
        if (attempt < this.maxRetryAttempts) {
          const delayMs = this.retryDelayMs * Math.pow(2, attempt - 1);
          await new Promise(resolve => setTimeout(resolve, delayMs));
        }
      }
    }

    throw lastError;
  }

  /**
   * Store event locally for retry during EventBridge outages
   * @param {Object} buildEvent - Build event data
   * @param {string} detailType - Event detail type
   * @param {Error} error - Original publication error
   * @private
   */
  async _storeEventForRetry(buildEvent, detailType, error) {
    if (!this.localEventTableName) {
      console.warn('No local event table configured, cannot store event for retry');
      return;
    }

    try {
      const eventId = `${buildEvent.buildId}-${Date.now()}`;
      const eventBridgeEvent = this._createEventBridgeEvent(buildEvent, detailType);

      const item = {
        eventId: { S: eventId },
        source: { S: eventBridgeEvent.Source },
        detailType: { S: eventBridgeEvent.DetailType },
        detail: { S: eventBridgeEvent.Detail },
        eventBusName: { S: eventBridgeEvent.EventBusName },
        originalError: { S: JSON.stringify({ name: error.name, message: error.message }) },
        retryCount: { N: '0' },
        createdAt: { S: new Date().toISOString() },
        ttl: { N: Math.floor(Date.now() / 1000) + (7 * 24 * 60 * 60) } // 7 days TTL
      };

      const command = new PutItemCommand({
        TableName: this.localEventTableName,
        Item: item
      });

      await this.dynamoClient.send(command);
      
      console.log('Event stored locally for retry', {
        eventId,
        buildId: buildEvent.buildId,
        detailType,
        tableName: this.localEventTableName
      });

    } catch (storeError) {
      console.error('Failed to store event locally', {
        buildId: buildEvent.buildId,
        detailType,
        originalError: error.message,
        storeError: storeError.message
      });
    }
  }

  /**
   * Get stored events for retry
   * @returns {Promise<Array>} Array of stored events
   * @private
   */
  async _getStoredEvents() {
    const command = new ScanCommand({
      TableName: this.localEventTableName,
      FilterExpression: 'retryCount < :maxRetries',
      ExpressionAttributeValues: {
        ':maxRetries': { N: '5' } // Max 5 retry attempts per event
      }
    });

    const response = await this.dynamoClient.send(command);
    
    return response.Items.map(item => ({
      eventId: item.eventId.S,
      source: item.source.S,
      detailType: item.detailType.S,
      detail: item.detail.S,
      eventBusName: item.eventBusName.S,
      retryCount: parseInt(item.retryCount.N, 10),
      createdAt: item.createdAt.S
    }));
  }

  /**
   * Delete stored event after successful retry
   * @param {string} eventId - Event ID to delete
   * @private
   */
  async _deleteStoredEvent(eventId) {
    const command = new DeleteItemCommand({
      TableName: this.localEventTableName,
      Key: {
        eventId: { S: eventId }
      }
    });

    await this.dynamoClient.send(command);
  }

  /**
   * Update retry count for stored event
   * @param {string} eventId - Event ID to update
   * @private
   */
  async _updateStoredEventRetryCount(eventId) {
    const command = new UpdateItemCommand({
      TableName: this.localEventTableName,
      Key: {
        eventId: { S: eventId }
      },
      UpdateExpression: 'SET retryCount = retryCount + :inc',
      ExpressionAttributeValues: {
        ':inc': { N: '1' }
      }
    });

    await this.dynamoClient.send(command);
  }
}

// Export for testing and external use
export default EventPublisher;