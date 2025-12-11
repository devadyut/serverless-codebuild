import { describe, it, expect, beforeEach } from 'vitest';
import { getConfig, validateConfig } from '../src/lib/config.js';

describe('Configuration Management', () => {
  beforeEach(() => {
    // Reset environment variables for each test
    delete process.env.MAX_RETRY_ATTEMPTS;
    delete process.env.MAX_CONCURRENT_BUILDS;
    delete process.env.RATE_LIMIT_PER_MINUTE;
  });

  it('should load configuration values (from .env or defaults)', () => {
    const config = getConfig();
    
    expect(config.region).toBe('eu-west-1');
    expect(config.stage).toBe('dev');
    expect(config.maxRetryAttempts).toBeGreaterThan(0);
    expect(config.baseDelayMs).toBeGreaterThan(0);
    expect(config.maxDelayMs).toBeGreaterThan(config.baseDelayMs);
    expect(config.jitterFactor).toBeGreaterThan(0);
    expect(config.maxConcurrentBuilds).toBeGreaterThan(0);
    expect(config.rateLimitPerMinute).toBeGreaterThan(0);
    expect(['debug', 'info', 'warn', 'error']).toContain(config.logLevel);
  });

  it('should override defaults with environment variables', () => {
    process.env.MAX_RETRY_ATTEMPTS = '3';
    process.env.MAX_CONCURRENT_BUILDS = '5';
    process.env.RATE_LIMIT_PER_MINUTE = '50';
    process.env.LOG_LEVEL = 'debug';
    
    const config = getConfig();
    
    expect(config.maxRetryAttempts).toBe(3);
    expect(config.maxConcurrentBuilds).toBe(5);
    expect(config.rateLimitPerMinute).toBe(50);
    expect(config.logLevel).toBe('debug');
  });

  it('should validate configuration correctly', () => {
    const validConfig = {
      buildQueueUrl: 'https://sqs.eu-west-1.amazonaws.com/123456789012/test-queue',
      eventBusName: 'test-event-bus',
      maxRetryAttempts: 5,
      maxConcurrentBuilds: 10,
      rateLimitPerMinute: 100
    };
    
    const errors = validateConfig(validConfig);
    expect(errors).toHaveLength(0);
  });

  it('should return validation errors for invalid configuration', () => {
    const invalidConfig = {
      buildQueueUrl: '', // Missing required field
      eventBusName: '', // Missing required field
      maxRetryAttempts: 15, // Out of range
      maxConcurrentBuilds: 150, // Out of range
      rateLimitPerMinute: 2000 // Out of range
    };
    
    const errors = validateConfig(invalidConfig);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors).toContain('BUILD_QUEUE_URL is required');
    expect(errors).toContain('EVENT_BUS_NAME is required');
    expect(errors).toContain('MAX_RETRY_ATTEMPTS must be between 1 and 10');
    expect(errors).toContain('MAX_CONCURRENT_BUILDS must be between 1 and 100');
    expect(errors).toContain('RATE_LIMIT_PER_MINUTE must be between 1 and 1000');
  });
});