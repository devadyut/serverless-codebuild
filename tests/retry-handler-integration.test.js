import { describe, it, expect } from 'vitest';
import { RetryHandler, CodeBuildClientWrapper } from '../src/lib/retry-handler.js';

describe('RetryHandler Integration Tests', () => {
  it('should create RetryHandler with default configuration', () => {
    const handler = new RetryHandler();
    
    expect(handler.config.maxAttempts).toBe(5);
    expect(handler.config.baseDelayMs).toBe(1000);
    expect(handler.config.maxDelayMs).toBe(300000);
    expect(handler.config.jitterFactor).toBe(0.1);
    expect(handler.config.retryableStatusCodes).toContain(429);
    expect(handler.config.retryableStatusCodes).toContain(500);
  });

  it('should create RetryHandler with custom configuration', () => {
    const customConfig = {
      maxAttempts: 3,
      baseDelayMs: 2000,
      maxDelayMs: 60000,
      jitterFactor: 0.2
    };
    
    const handler = new RetryHandler(customConfig);
    
    expect(handler.config.maxAttempts).toBe(3);
    expect(handler.config.baseDelayMs).toBe(2000);
    expect(handler.config.maxDelayMs).toBe(60000);
    expect(handler.config.jitterFactor).toBe(0.2);
  });

  it('should create CodeBuildClientWrapper', () => {
    const wrapper = new CodeBuildClientWrapper();
    
    expect(wrapper.retryHandler).toBeInstanceOf(RetryHandler);
  });

  it('should validate backoff calculation bounds', () => {
    const handler = new RetryHandler({
      baseDelayMs: 500,
      maxDelayMs: 10000,
      jitterFactor: 0.1
    });

    // Test multiple attempts to ensure bounds are respected
    for (let attempt = 1; attempt <= 10; attempt++) {
      const delay = handler.calculateBackoff(attempt);
      
      // Should always be at least 1 second (1000ms)
      expect(delay).toBeGreaterThanOrEqual(1000);
      
      // Should never exceed maxDelayMs
      expect(delay).toBeLessThanOrEqual(10000);
    }
  });

  it('should handle different error types correctly', () => {
    const handler = new RetryHandler();

    // Throttling errors should be retryable
    const throttlingError = new Error('Throttling');
    throttlingError.name = 'ThrottlingException';
    expect(handler.shouldRetry(throttlingError)).toBe(true);

    // HTTP 429 should be retryable
    const rateLimitError = new Error('Rate Limited');
    rateLimitError.$metadata = { httpStatusCode: 429 };
    expect(handler.shouldRetry(rateLimitError)).toBe(true);

    // HTTP 500 should be retryable
    const serverError = new Error('Server Error');
    serverError.$metadata = { httpStatusCode: 500 };
    expect(handler.shouldRetry(serverError)).toBe(true);

    // Validation errors should not be retryable
    const validationError = new Error('Validation Error');
    validationError.name = 'ValidationException';
    validationError.$metadata = { httpStatusCode: 400 };
    expect(handler.shouldRetry(validationError)).toBe(false);

    // Not found errors should not be retryable
    const notFoundError = new Error('Not Found');
    notFoundError.$metadata = { httpStatusCode: 404 };
    expect(handler.shouldRetry(notFoundError)).toBe(false);
  });
});