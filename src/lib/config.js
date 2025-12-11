/**
 * Configuration management for CodeBuild Service
 * Provides environment-specific settings and validation
 */

// Load environment variables from .env file in development
if (process.env.NODE_ENV !== 'production') {
  try {
    await import('dotenv/config');
  } catch (error) {
    // dotenv not available in Lambda runtime, ignore
  }
}

export const getConfig = () => {
  return {
    // AWS Configuration
    region: process.env.AWS_REGION || process.env.REGION || 'eu-west-1',
    stage: process.env.STAGE || 'dev',
    
    // Queue Configuration
    buildQueueUrl: process.env.BUILD_QUEUE_URL,
    buildDlqUrl: process.env.BUILD_DLQ_URL,
    eventBusName: process.env.EVENT_BUS_NAME,
    
    // DynamoDB Configuration
    localEventTableName: process.env.LOCAL_EVENT_TABLE_NAME,
    buildTrackingTableName: process.env.BUILD_TRACKING_TABLE_NAME,
    failedEventTableName: process.env.FAILED_EVENT_TABLE_NAME,
    
    // Retry Configuration
    maxRetryAttempts: parseInt(process.env.MAX_RETRY_ATTEMPTS || '5', 10),
    baseDelayMs: parseInt(process.env.BASE_DELAY_MS || '1000', 10),
    maxDelayMs: parseInt(process.env.MAX_DELAY_MS || '300000', 10), // 5 minutes
    jitterFactor: parseFloat(process.env.JITTER_FACTOR || '0.1'),
    
    // Rate Limiting Configuration
    maxConcurrentBuilds: parseInt(process.env.MAX_CONCURRENT_BUILDS || '10', 10),
    rateLimitPerMinute: parseInt(process.env.RATE_LIMIT_PER_MINUTE || '100', 10),
    
    // Function Configuration
    functionName: process.env.FUNCTION_NAME || 'unknown',
    
    // Logging Configuration
    logLevel: process.env.LOG_LEVEL || 'info',
    
    // Metrics Configuration
    metricsNamespace: process.env.METRICS_NAMESPACE || 'CodeBuild/ThrottlingSolution',
    metricsFlushInterval: parseInt(process.env.METRICS_FLUSH_INTERVAL || '60000', 10), // 1 minute
    
    // Monitoring Configuration
    snsTopicArn: process.env.SNS_TOPIC_ARN,
    dashboardName: process.env.DASHBOARD_NAME,
    
    // Local Development Configuration
    serverlessOfflinePort: parseInt(process.env.SERVERLESS_OFFLINE_PORT || '3000', 10),
    serverlessOfflineHost: process.env.SERVERLESS_OFFLINE_HOST || 'localhost',
    
    // Testing Configuration
    testTimeout: parseInt(process.env.TEST_TIMEOUT || '10000', 10),
    propertyTestIterations: parseInt(process.env.PROPERTY_TEST_ITERATIONS || '100', 10)
  };
};

export const validateConfig = (config) => {
  const errors = [];
  
  if (!config.buildQueueUrl) {
    errors.push('BUILD_QUEUE_URL is required');
  }
  
  if (!config.eventBusName) {
    errors.push('EVENT_BUS_NAME is required');
  }
  
  if (config.maxRetryAttempts < 1 || config.maxRetryAttempts > 10) {
    errors.push('MAX_RETRY_ATTEMPTS must be between 1 and 10');
  }
  
  if (config.maxConcurrentBuilds < 1 || config.maxConcurrentBuilds > 100) {
    errors.push('MAX_CONCURRENT_BUILDS must be between 1 and 100');
  }
  
  if (config.rateLimitPerMinute < 1 || config.rateLimitPerMinute > 1000) {
    errors.push('RATE_LIMIT_PER_MINUTE must be between 1 and 1000');
  }
  
  return errors;
};

// Default export for convenience
export default {
  getConfig,
  validateConfig
};