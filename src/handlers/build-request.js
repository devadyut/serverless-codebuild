/**
 * Build Request Lambda Handler
 * API Gateway handler for build requests with routing to immediate or queued strategies
 * Implements request validation, correlation ID generation, and proper response formatting
 */

import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { CodeBuildClientWrapper } from '../lib/retry-handler.js';
import { getConfig, validateConfig } from '../lib/config.js';
import { createLambdaLogger, createCorrelationLogger } from '../lib/logger.js';
// Removed metrics import - using simple debug logging
import { v4 as uuidv4 } from 'uuid';

/**
 * Build request schema for validation
 */
export const buildRequestSchema = {
  id: 'string',
  projectName: 'string',
  sourceVersion: 'string',
  environmentVariables: 'object',    // key-value pairs
  buildspec: 'string',              // optional
  timeoutInMinutes: 'number',
  queuedTimeoutInMinutes: 'number',
  strategy: 'string',               // 'immediate' or 'queued'
  priority: 'number',
  submittedAt: 'Date',
  submittedBy: 'string',
  correlationId: 'string'
};

/**
 * Build status schema for responses
 */
export const buildStatusSchema = {
  id: 'string',
  status: 'string',        // 'QUEUED', 'IN_PROGRESS', 'SUCCEEDED', 'FAILED', 'STOPPED'
  phase: 'string',         // optional
  startTime: 'Date',       // optional
  endTime: 'Date',         // optional
  currentPhase: 'string',  // optional
  logs: 'object',          // optional BuildLogs object
  artifacts: 'array',      // optional array of BuildArtifacts objects
  retryCount: 'number',    // optional
  queuePosition: 'number'  // optional
};

/**
 * Build request handler class
 */
class BuildRequestHandler {
  constructor() {
    this.config = getConfig();
    this.sqsClient = new SQSClient({ region: this.config.region });
    this.codeBuildClient = new CodeBuildClientWrapper();
    // Removed metrics - using simple debug logging
    
    // In-memory storage for request tracking (in production, use DynamoDB)
    this.requestTracker = new Map();
    
    // Validate configuration
    const configErrors = validateConfig(this.config);
    if (configErrors.length > 0) {
      throw new Error(`Configuration validation failed: ${configErrors.join(', ')}`);
    }
  }

  /**
   * Handle API Gateway events
   * @param {Object} event - API Gateway event
   * @param {Object} context - Lambda context
   * @returns {Object} API Gateway response
   */
  async handleRequest(event, context) {
    const requestId = context.awsRequestId;
    const method = event.httpMethod;
    const path = event.path;
    const startTime = Date.now();
    
    // Create logger with Lambda context
    const logger = createLambdaLogger(context);
    
    logger.info('Build request handler invoked', {
      method,
      path,
      userAgent: event.headers?.['User-Agent'],
      sourceIp: event.requestContext?.identity?.sourceIp
    });

    try {
      // Route based on HTTP method and path
      switch (method) {
        case 'POST':
          if (path === '/build-request') {
            return await this._handleBuildSubmission(event, requestId);
          }
          break;
          
        case 'GET':
          if (path.startsWith('/build-status/')) {
            const buildId = this._extractPathParameter(path, '/build-status/');
            return await this._handleStatusPolling(buildId, requestId);
          }
          break;
          
        case 'DELETE':
          if (path.startsWith('/build/')) {
            const buildId = this._extractPathParameter(path, '/build/');
            return await this._handleBuildCancellation(buildId, requestId);
          }
          break;
      }

      // Route not found
      const response = this._createApiResponse(404, {
        error: 'Not Found',
        message: `Route ${method} ${path} not found`
      }, requestId);
      
      // Debug logging for API request
      const duration = Date.now() - startTime;
      console.log('API request completed', {
        requestId,
        method,
        path,
        statusCode: 404,
        duration
      });
      
      return response;

    } catch (error) {
      logger.logErrorWithCorrelation(requestId, requestId, 'api_request', error, {
        method,
        path
      });

      // Debug logging for error
      console.error('API request error', {
        requestId,
        method,
        path,
        error: error.name,
        message: error.message
      });
      
      const duration = Date.now() - startTime;
      console.log('API request completed with error', {
        requestId,
        method,
        path,
        statusCode: 500,
        duration
      });

      return this._createApiResponse(500, {
        error: 'Internal Server Error',
        message: 'An unexpected error occurred',
        correlationId: requestId
      }, requestId);
    } finally {
      // Debug logging for Lambda execution
      const duration = Date.now() - startTime;
      console.log('Lambda execution completed', {
        requestId,
        functionName: context.functionName,
        duration,
        remainingTime: context.getRemainingTimeInMS ? context.getRemainingTimeInMS() : 'unknown'
      });
    }
  }

  /**
   * Handle build submission requests
   * @param {Object} event - API Gateway event
   * @param {string} requestId - Request ID for tracking
   * @returns {Object} API Gateway response
   * @private
   */
  async _handleBuildSubmission(event, requestId) {
    const startTime = Date.now();
    let correlationId;
    
    try {
      // Parse and validate request body
      const buildRequest = this._parseAndValidateRequest(event.body, requestId);
      
      // Generate correlation ID if not provided
      if (!buildRequest.correlationId) {
        buildRequest.correlationId = this._generateCorrelationId();
      }
      
      correlationId = buildRequest.correlationId;

      // Add metadata
      buildRequest.id = buildRequest.correlationId;
      buildRequest.submittedAt = new Date().toISOString();
      buildRequest.submittedBy = this._extractSubmitter(event);

      // Create correlation logger
      const logger = createCorrelationLogger(correlationId, { requestId });
      
      logger.logRequestProcessing(requestId, correlationId, 'build_submission', {
        projectName: buildRequest.projectName,
        strategy: buildRequest.strategy
      });

      // Route based on strategy
      let response;
      if (buildRequest.strategy === 'immediate') {
        response = await this._handleImmediateStrategy(buildRequest, requestId, logger);
      } else {
        response = await this._handleQueuedStrategy(buildRequest, requestId, logger);
      }

      // Track request for status polling
      this._trackRequest(buildRequest, response);
      
      // Log successful completion
      const duration = Date.now() - startTime;
      logger.logRequestCompletion(requestId, correlationId, 'build_submission', 'success', duration, {
        strategy: buildRequest.strategy,
        statusCode: response.statusCode
      });
      
      // Debug logging for API request
      console.log('Build submission completed', {
        correlationId,
        statusCode: response.statusCode,
        duration,
        strategy: buildRequest.strategy
      });

      return response;

    } catch (error) {
      if (error.name === 'ValidationError') {
        const duration = Date.now() - startTime;
        console.log('Build submission validation failed', {
          correlationId: correlationId || requestId,
          statusCode: 400,
          duration,
          error: error.message
        });
        
        return this._createApiResponse(400, {
          error: 'Bad Request',
          message: error.message,
          correlationId: correlationId || requestId
        }, requestId);
      }

      throw error;
    }
  }

  /**
   * Handle immediate strategy - direct CodeBuild API call with retry
   * @param {Object} buildRequest - Validated build request
   * @param {string} requestId - Request ID for tracking
   * @returns {Object} API Gateway response
   * @private
   */
  async _handleImmediateStrategy(buildRequest, requestId, logger) {
    const startTime = Date.now();
    
    try {
      logger.info('Executing immediate strategy', {
        projectName: buildRequest.projectName
      });

      const buildResponse = await this.codeBuildClient.startBuild(
        buildRequest, 
        buildRequest.correlationId
      );

      const duration = Date.now() - startTime;
      logger.info('Immediate build started successfully', {
        buildId: buildResponse.build.id,
        duration
      });
      
      // Debug logging for build start
      console.log('Build started via immediate strategy', {
        correlationId: buildRequest.correlationId,
        projectName: buildRequest.projectName,
        buildId: buildResponse.build.id
      });

      return this._createApiResponse(200, {
        status: 'success',
        message: 'Build started successfully',
        data: {
          buildId: buildResponse.build.id,
          projectName: buildRequest.projectName,
          status: 'IN_PROGRESS',
          correlationId: buildRequest.correlationId,
          strategy: 'immediate',
          startTime: buildResponse.build.startTime || new Date().toISOString()
        }
      }, requestId);

    } catch (error) {
      logger.logErrorWithCorrelation(requestId, buildRequest.correlationId, 'immediate_strategy', error, {
        projectName: buildRequest.projectName
      });
      
      // Debug logging for immediate strategy error
      console.error('Immediate strategy failed', {
        correlationId: buildRequest.correlationId,
        projectName: buildRequest.projectName,
        error: error.name,
        message: error.message,
        isThrottling: error.name === 'ThrottlingException' || error.name === 'TooManyRequestsException'
      });

      // Return error response but don't throw - this is expected behavior
      return this._createApiResponse(503, {
        error: 'Service Unavailable',
        message: 'Build could not be started immediately. Consider using queued strategy.',
        details: error.message,
        correlationId: buildRequest.correlationId,
        suggestion: 'Retry with strategy: "queued"'
      }, requestId);
    }
  }

  /**
   * Handle queued strategy - send to SQS queue
   * @param {Object} buildRequest - Validated build request
   * @param {string} requestId - Request ID for tracking
   * @returns {Object} API Gateway response
   * @private
   */
  async _handleQueuedStrategy(buildRequest, requestId, logger) {
    const startTime = Date.now();
    
    try {
      logger.info('Executing queued strategy', {
        projectName: buildRequest.projectName
      });

      // Send to SQS queue
      const queueMessage = {
        buildRequest,
        queuedAt: new Date().toISOString(),
        priority: buildRequest.priority || 5
      };

      const command = new SendMessageCommand({
        QueueUrl: this.config.buildQueueUrl,
        MessageBody: JSON.stringify(queueMessage),
        MessageAttributes: {
          'ProjectName': {
            DataType: 'String',
            StringValue: buildRequest.projectName
          },
          'CorrelationId': {
            DataType: 'String',
            StringValue: buildRequest.correlationId
          },
          'Priority': {
            DataType: 'Number',
            StringValue: String(buildRequest.priority || 5)
          },
          'Strategy': {
            DataType: 'String',
            StringValue: 'queued'
          }
        }
      });

      const sqsResponse = await this.sqsClient.send(command);

      const duration = Date.now() - startTime;
      logger.info('Build request queued successfully', {
        messageId: sqsResponse.MessageId,
        queueUrl: this.config.buildQueueUrl,
        duration
      });
      
      // Debug logging for queue operation
      console.log('Build request queued', {
        correlationId: buildRequest.correlationId,
        projectName: buildRequest.projectName,
        queueUrl: this.config.buildQueueUrl,
        messageId: sqsResponse.MessageId
      });
      logger.logQueueOperation(buildRequest.correlationId, 'enqueue', 'BuildQueue', 1);

      // Return immediate acknowledgment with tracking information
      return this._createApiResponse(202, {
        status: 'accepted',
        message: 'Build request queued successfully',
        data: {
          correlationId: buildRequest.correlationId,
          projectName: buildRequest.projectName,
          status: 'QUEUED',
          strategy: 'queued',
          priority: buildRequest.priority || 5,
          queuedAt: queueMessage.queuedAt,
          messageId: sqsResponse.MessageId,
          estimatedStartTime: this._estimateStartTime(buildRequest.priority || 5)
        }
      }, requestId);

    } catch (error) {
      logger.logErrorWithCorrelation(requestId, buildRequest.correlationId, 'queued_strategy', error, {
        projectName: buildRequest.projectName
      });
      
      // Debug logging for queued strategy error
      console.error('Queued strategy failed', {
        correlationId: buildRequest.correlationId,
        projectName: buildRequest.projectName,
        error: error.name,
        message: error.message
      });

      throw error;
    }
  }

  /**
   * Handle status polling requests
   * @param {string} buildId - Build ID or correlation ID
   * @param {string} requestId - Request ID for tracking
   * @returns {Object} API Gateway response
   * @private
   */
  async _handleStatusPolling(buildId, requestId) {
    try {
      console.log('Handling status polling', {
        requestId,
        buildId
      });

      // Check in-memory tracker first
      const trackedRequest = this.requestTracker.get(buildId);
      if (trackedRequest) {
        console.log('Found tracked request', {
          requestId,
          buildId,
          status: trackedRequest.status
        });

        return this._createApiResponse(200, {
          status: 'success',
          data: trackedRequest
        }, requestId);
      }

      // If not in tracker, try to get from CodeBuild API
      try {
        const buildInfo = await this.codeBuildClient.getBuildInfo([buildId]);
        
        if (buildInfo.builds && buildInfo.builds.length > 0) {
          const build = buildInfo.builds[0];
          
          const statusData = {
            id: build.id,
            status: build.buildStatus,
            phase: build.currentPhase,
            startTime: build.startTime,
            endTime: build.endTime,
            projectName: build.projectName,
            logs: build.logs ? {
              groupName: build.logs.groupName,
              streamName: build.logs.streamName,
              deepLink: build.logs.deepLink
            } : null
          };

          return this._createApiResponse(200, {
            status: 'success',
            data: statusData
          }, requestId);
        }
      } catch (codeBuildError) {
        console.log('Build not found in CodeBuild API', {
          requestId,
          buildId,
          error: codeBuildError.message
        });
      }

      // Build not found
      return this._createApiResponse(404, {
        error: 'Not Found',
        message: `Build with ID ${buildId} not found`,
        correlationId: requestId
      }, requestId);

    } catch (error) {
      console.error('Status polling failed', {
        requestId,
        buildId,
        error: error.message
      });

      throw error;
    }
  }

  /**
   * Handle build cancellation requests
   * @param {string} buildId - Build ID to cancel
   * @param {string} requestId - Request ID for tracking
   * @returns {Object} API Gateway response
   * @private
   */
  async _handleBuildCancellation(buildId, requestId) {
    try {
      console.log('Handling build cancellation', {
        requestId,
        buildId
      });

      const stopResponse = await this.codeBuildClient.stopBuild(buildId);

      console.log('Build cancelled successfully', {
        requestId,
        buildId,
        status: stopResponse.build?.buildStatus
      });

      // Update tracker if present
      if (this.requestTracker.has(buildId)) {
        const tracked = this.requestTracker.get(buildId);
        tracked.status = 'STOPPED';
        tracked.endTime = new Date().toISOString();
        this.requestTracker.set(buildId, tracked);
      }

      return this._createApiResponse(200, {
        status: 'success',
        message: 'Build cancelled successfully',
        data: {
          buildId: buildId,
          status: 'STOPPED',
          stoppedAt: new Date().toISOString()
        }
      }, requestId);

    } catch (error) {
      console.error('Build cancellation failed', {
        requestId,
        buildId,
        error: error.message
      });

      if (error.name === 'ResourceNotFoundException') {
        return this._createApiResponse(404, {
          error: 'Not Found',
          message: `Build with ID ${buildId} not found`,
          correlationId: requestId
        }, requestId);
      }

      throw error;
    }
  }

  /**
   * Parse and validate request body
   * @param {string} body - Request body JSON string
   * @param {string} requestId - Request ID for tracking
   * @returns {Object} Validated build request
   * @private
   */
  _parseAndValidateRequest(body, requestId) {
    if (!body) {
      const error = new Error('Request body is required');
      error.name = 'ValidationError';
      throw error;
    }

    let parsedBody;
    try {
      parsedBody = JSON.parse(body);
    } catch (parseError) {
      const error = new Error('Invalid JSON in request body');
      error.name = 'ValidationError';
      throw error;
    }

    // Validate required fields
    if (!parsedBody.projectName) {
      const error = new Error('projectName is required');
      error.name = 'ValidationError';
      throw error;
    }

    // Sanitize and validate project name
    if (typeof parsedBody.projectName !== 'string' || 
        !/^[A-Za-z0-9][A-Za-z0-9\-_]{0,254}$/.test(parsedBody.projectName)) {
      const error = new Error('projectName must be a valid CodeBuild project name');
      error.name = 'ValidationError';
      throw error;
    }

    // Validate strategy
    if (parsedBody.strategy && !['immediate', 'queued'].includes(parsedBody.strategy)) {
      const error = new Error('strategy must be either "immediate" or "queued"');
      error.name = 'ValidationError';
      throw error;
    }

    // Set default strategy
    if (!parsedBody.strategy) {
      parsedBody.strategy = 'queued';
    }

    // Validate timeout values
    if (parsedBody.timeoutInMinutes !== undefined) {
      if (!Number.isInteger(parsedBody.timeoutInMinutes) || 
          parsedBody.timeoutInMinutes < 5 || 
          parsedBody.timeoutInMinutes > 480) {
        const error = new Error('timeoutInMinutes must be an integer between 5 and 480');
        error.name = 'ValidationError';
        throw error;
      }
    }

    // Validate priority
    if (parsedBody.priority !== undefined) {
      if (!Number.isInteger(parsedBody.priority) || 
          parsedBody.priority < 1 || 
          parsedBody.priority > 10) {
        const error = new Error('priority must be an integer between 1 and 10');
        error.name = 'ValidationError';
        throw error;
      }
    }

    // Sanitize environment variables
    if (parsedBody.environmentVariables) {
      if (typeof parsedBody.environmentVariables !== 'object' || 
          Array.isArray(parsedBody.environmentVariables)) {
        const error = new Error('environmentVariables must be an object');
        error.name = 'ValidationError';
        throw error;
      }

      // Ensure all values are strings
      for (const [key, value] of Object.entries(parsedBody.environmentVariables)) {
        parsedBody.environmentVariables[key] = String(value);
      }
    }

    console.log('Request validation successful', {
      requestId,
      projectName: parsedBody.projectName,
      strategy: parsedBody.strategy
    });

    return parsedBody;
  }

  /**
   * Generate a unique correlation ID
   * @returns {string} Correlation ID
   * @private
   */
  _generateCorrelationId() {
    return `build-${Date.now()}-${uuidv4().substring(0, 8)}`;
  }

  /**
   * Extract submitter information from API Gateway event
   * @param {Object} event - API Gateway event
   * @returns {string} Submitter identifier
   * @private
   */
  _extractSubmitter(event) {
    // Try to extract from various sources
    const requestContext = event.requestContext || {};
    
    // Check for API key
    if (event.headers && event.headers['x-api-key']) {
      return `api-key:${event.headers['x-api-key'].substring(0, 8)}...`;
    }

    // Check for authorization header
    if (event.headers && event.headers.Authorization) {
      return 'authenticated-user';
    }

    // Check for source IP
    if (requestContext.identity && requestContext.identity.sourceIp) {
      return `ip:${requestContext.identity.sourceIp}`;
    }

    return 'anonymous';
  }

  /**
   * Extract path parameter from URL path
   * @param {string} path - URL path
   * @param {string} prefix - Path prefix to remove
   * @returns {string} Extracted parameter
   * @private
   */
  _extractPathParameter(path, prefix) {
    return path.substring(prefix.length);
  }

  /**
   * Track request for status polling
   * @param {Object} buildRequest - Build request
   * @param {Object} response - API response
   * @private
   */
  _trackRequest(buildRequest, response) {
    const responseBody = JSON.parse(response.body);
    const trackingData = {
      correlationId: buildRequest.correlationId,
      projectName: buildRequest.projectName,
      strategy: buildRequest.strategy,
      status: responseBody.data?.status || 'UNKNOWN',
      submittedAt: buildRequest.submittedAt,
      buildId: responseBody.data?.buildId,
      messageId: responseBody.data?.messageId
    };

    // Store by both correlation ID and build ID (if available)
    this.requestTracker.set(buildRequest.correlationId, trackingData);
    if (responseBody.data?.buildId) {
      this.requestTracker.set(responseBody.data.buildId, trackingData);
    }

    console.log('Request tracked', {
      correlationId: buildRequest.correlationId,
      buildId: responseBody.data?.buildId,
      status: trackingData.status
    });
  }

  /**
   * Estimate start time for queued builds based on priority
   * @param {number} priority - Build priority (1-10)
   * @returns {string} Estimated start time ISO string
   * @private
   */
  _estimateStartTime(priority) {
    // Simple estimation: higher priority = sooner start
    // In production, this would use queue depth and processing rates
    const baseDelayMinutes = (11 - priority) * 2; // 2-20 minutes based on priority
    const estimatedStart = new Date(Date.now() + baseDelayMinutes * 60 * 1000);
    return estimatedStart.toISOString();
  }

  /**
   * Create standardized API Gateway response
   * @param {number} statusCode - HTTP status code
   * @param {Object} body - Response body
   * @param {string} requestId - Request ID for tracking
   * @returns {Object} API Gateway response
   * @private
   */
  _createApiResponse(statusCode, body, requestId) {
    const response = {
      statusCode,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type,X-Amz-Date,Authorization,X-Api-Key,X-Amz-Security-Token',
        'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
        'X-Request-Id': requestId
      },
      body: JSON.stringify({
        ...body,
        timestamp: new Date().toISOString(),
        requestId
      })
    };

    console.log('API response created', {
      requestId,
      statusCode,
      bodySize: response.body.length
    });

    return response;
  }
}

/**
 * Lambda handler function for API Gateway events
 * @param {Object} event - API Gateway event
 * @param {Object} context - Lambda context
 * @returns {Object} API Gateway response
 */
export const handler = async (event, context) => {
  const logger = createLambdaLogger(context);
  const startTime = Date.now();
  
  logger.info('Build request Lambda invoked', {
    method: event.httpMethod,
    path: event.path,
    userAgent: event.headers?.['User-Agent']
  });

  try {
    const requestHandler = new BuildRequestHandler();
    const response = await requestHandler.handleRequest(event, context);
    
    const duration = Date.now() - startTime;
    logger.info('Build request Lambda completed successfully', {
      statusCode: response.statusCode,
      duration
    });
    
    return response;
    
  } catch (error) {
    logger.logErrorWithCorrelation(context.awsRequestId, context.awsRequestId, 'lambda_handler', error);
    
    // Debug logging for handler error
    console.error('Lambda handler failed', {
      requestId: context.awsRequestId,
      error: error.name,
      message: error.message
    });
    
    // Return generic error response
    return {
      statusCode: 500,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'X-Request-Id': context.awsRequestId
      },
      body: JSON.stringify({
        error: 'Internal Server Error',
        message: 'An unexpected error occurred',
        requestId: context.awsRequestId,
        timestamp: new Date().toISOString()
      })
    };
  }
};

// Export for testing
export { BuildRequestHandler };