import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { RetryHandler, CodeBuildClientWrapper } from '../src/lib/retry-handler.js';

// Mock AWS SDK clients
vi.mock('@aws-sdk/client-codebuild', () => {
  const MockCodeBuildClient = function() {
    return {
      send: vi.fn()
    };
  };
  
  return {
    CodeBuildClient: MockCodeBuildClient,
    StartBuildCommand: function(input) { return { input }; },
    BatchGetBuildsCommand: function(input) { return { input }; },
    StopBuildCommand: function(input) { return { input }; }
  };
});

vi.mock('@aws-sdk/client-sqs', () => {
  const MockSQSClient = function() {
    return {
      send: vi.fn()
    };
  };
  
  return {
    SQSClient: MockSQSClient,
    SendMessageCommand: function(input) { return { input }; }
  };
});

vi.mock('../src/lib/config.js', () => ({
  getConfig: vi.fn(() => ({
    region: 'eu-west-1',
    buildDlqUrl: 'https://sqs.eu-west-1.amazonaws.com/123456789012/test-dlq'
  }))
}));

describe('RetryHandler', () => {
  let retryHandler;
  let mockCodeBuildClient;
  let mockSqsClient;

  beforeEach(() => {
    // Reset all mocks
    vi.clearAllMocks();
    
    // Create retry handler with test configuration
    retryHandler = new RetryHandler({
      maxAttempts: 3,
      baseDelayMs: 100,
      maxDelayMs: 5000,
      jitterFactor: 0.1
    });

    mockCodeBuildClient = retryHandler.codeBuildClient;
    mockSqsClient = retryHandler.sqsClient;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('calculateBackoff', () => {
    it('should calculate exponential backoff correctly', () => {
      // Use a handler with higher base delay to avoid minimum delay clamping
      const testHandler = new RetryHandler({
        baseDelayMs: 2000,
        maxDelayMs: 30000,
        jitterFactor: 0.05 // Smaller jitter for more predictable testing
      });

      const delay1 = testHandler.calculateBackoff(1);
      const delay2 = testHandler.calculateBackoff(2);
      const delay3 = testHandler.calculateBackoff(3);

      // First attempt should be around baseDelayMs (2000ms)
      expect(delay1).toBeGreaterThanOrEqual(1900);
      expect(delay1).toBeLessThanOrEqual(2100);

      // Second attempt should be around 2 * baseDelayMs (4000ms)
      expect(delay2).toBeGreaterThanOrEqual(3800);
      expect(delay2).toBeLessThanOrEqual(4200);

      // Third attempt should be around 4 * baseDelayMs (8000ms)
      expect(delay3).toBeGreaterThanOrEqual(7600);
      expect(delay3).toBeLessThanOrEqual(8400);
    });

    it('should respect minimum delay of 1 second', () => {
      const handlerWithSmallDelay = new RetryHandler({
        baseDelayMs: 1,
        jitterFactor: 0
      });

      const delay = handlerWithSmallDelay.calculateBackoff(1);
      expect(delay).toBeGreaterThanOrEqual(1000);
    });

    it('should respect maximum delay limit', () => {
      const handlerWithLargeDelay = new RetryHandler({
        baseDelayMs: 10000,
        maxDelayMs: 5000,
        jitterFactor: 0
      });

      const delay = handlerWithLargeDelay.calculateBackoff(5);
      expect(delay).toBeLessThanOrEqual(5000);
    });

    it('should apply jitter correctly', () => {
      // Use a handler with higher base delay and jitter to avoid minimum delay clamping
      const testHandler = new RetryHandler({
        baseDelayMs: 2000,
        maxDelayMs: 30000,
        jitterFactor: 0.2 // Higher jitter for more variation
      });

      const delays = [];
      for (let i = 0; i < 20; i++) {
        delays.push(testHandler.calculateBackoff(2));
      }

      // With jitter, delays should vary
      const uniqueDelays = new Set(delays);
      expect(uniqueDelays.size).toBeGreaterThan(1);
    });
  });

  describe('shouldRetry', () => {
    it('should retry on throttling exceptions', () => {
      const throttlingError = new Error('Throttling');
      throttlingError.name = 'ThrottlingException';
      
      expect(retryHandler.shouldRetry(throttlingError)).toBe(true);
    });

    it('should retry on too many requests exceptions', () => {
      const tooManyRequestsError = new Error('Too many requests');
      tooManyRequestsError.name = 'TooManyRequestsException';
      
      expect(retryHandler.shouldRetry(tooManyRequestsError)).toBe(true);
    });

    it('should retry on retryable HTTP status codes', () => {
      const serverError = new Error('Server Error');
      serverError.$metadata = { httpStatusCode: 500 };
      
      expect(retryHandler.shouldRetry(serverError)).toBe(true);
    });

    it('should retry on service unavailable exceptions', () => {
      const serviceError = new Error('Service Unavailable');
      serviceError.name = 'ServiceUnavailableException';
      
      expect(retryHandler.shouldRetry(serviceError)).toBe(true);
    });

    it('should not retry on non-retryable errors', () => {
      const validationError = new Error('Validation Error');
      validationError.name = 'ValidationException';
      validationError.$metadata = { httpStatusCode: 400 };
      
      expect(retryHandler.shouldRetry(validationError)).toBe(false);
    });
  });

  describe('executeWithRetry', () => {
    it('should return response on successful first attempt', async () => {
      const mockResponse = { build: { id: 'build-123' } };
      mockCodeBuildClient.send.mockResolvedValueOnce(mockResponse);

      const request = { projectName: 'test-project' };
      const result = await retryHandler.executeWithRetry(request, 'corr-123');

      expect(result).toEqual(mockResponse);
      expect(mockCodeBuildClient.send).toHaveBeenCalledTimes(1);
    });

    it('should retry on retryable errors and succeed', async () => {
      const throttlingError = new Error('Throttling');
      throttlingError.name = 'ThrottlingException';
      
      const mockResponse = { build: { id: 'build-123' } };
      
      mockCodeBuildClient.send
        .mockRejectedValueOnce(throttlingError)
        .mockResolvedValueOnce(mockResponse);

      // Mock sleep to avoid actual delays in tests
      vi.spyOn(retryHandler, '_sleep').mockResolvedValue();

      const request = { projectName: 'test-project' };
      const result = await retryHandler.executeWithRetry(request, 'corr-123');

      expect(result).toEqual(mockResponse);
      expect(mockCodeBuildClient.send).toHaveBeenCalledTimes(2);
    });

    it('should fail immediately on non-retryable errors', async () => {
      const validationError = new Error('Validation Error');
      validationError.name = 'ValidationException';
      
      mockCodeBuildClient.send.mockRejectedValueOnce(validationError);

      const request = { projectName: 'test-project' };
      
      await expect(retryHandler.executeWithRetry(request, 'corr-123'))
        .rejects.toThrow('Validation Error');
      
      expect(mockCodeBuildClient.send).toHaveBeenCalledTimes(1);
    });

    it('should send to DLQ after max retries exceeded', async () => {
      const throttlingError = new Error('Throttling');
      throttlingError.name = 'ThrottlingException';
      
      mockCodeBuildClient.send.mockRejectedValue(throttlingError);
      mockSqsClient.send.mockResolvedValue({});

      // Mock sleep to avoid actual delays in tests
      vi.spyOn(retryHandler, '_sleep').mockResolvedValue();

      const request = { projectName: 'test-project' };
      
      await expect(retryHandler.executeWithRetry(request, 'corr-123'))
        .rejects.toThrow('Throttling');
      
      expect(mockCodeBuildClient.send).toHaveBeenCalledTimes(3); // maxAttempts
      expect(mockSqsClient.send).toHaveBeenCalledTimes(1); // DLQ message
    });

    it('should preserve original request parameters', async () => {
      const mockResponse = { build: { id: 'build-123' } };
      mockCodeBuildClient.send.mockResolvedValueOnce(mockResponse);

      const request = {
        projectName: 'test-project',
        sourceVersion: 'main',
        environmentVariables: { KEY1: 'value1', KEY2: 'value2' },
        buildspec: 'custom-buildspec.yml',
        timeoutInMinutes: 60,
        queuedTimeoutInMinutes: 30
      };

      await retryHandler.executeWithRetry(request, 'corr-123');

      // Get the command object that was passed to the client
      const commandCall = mockCodeBuildClient.send.mock.calls[0][0];
      const commandInput = commandCall.input;
      
      expect(commandInput.projectName).toBe('test-project');
      expect(commandInput.sourceVersion).toBe('main');
      expect(commandInput.buildspecOverride).toBe('custom-buildspec.yml');
      expect(commandInput.timeoutInMinutesOverride).toBe(60);
      expect(commandInput.queuedTimeoutInMinutesOverride).toBe(30);
      
      // Check environment variables transformation
      expect(commandInput.environmentVariablesOverride).toEqual([
        { name: 'KEY1', value: 'value1', type: 'PLAINTEXT' },
        { name: 'KEY2', value: 'value2', type: 'PLAINTEXT' }
      ]);
    });
  });
});

describe('CodeBuildClientWrapper', () => {
  let wrapper;
  let mockRetryHandler;

  beforeEach(() => {
    wrapper = new CodeBuildClientWrapper();
    mockRetryHandler = wrapper.retryHandler;
    
    // Mock the retry handler methods
    vi.spyOn(mockRetryHandler, 'executeWithRetry').mockResolvedValue({ build: { id: 'build-123' } });
    vi.spyOn(mockRetryHandler.codeBuildClient, 'send').mockResolvedValue({ builds: [] });
  });

  it('should start build with retry logic', async () => {
    const buildRequest = { projectName: 'test-project' };
    const result = await wrapper.startBuild(buildRequest, 'corr-123');

    expect(mockRetryHandler.executeWithRetry).toHaveBeenCalledWith(buildRequest, 'corr-123');
    expect(result).toEqual({ build: { id: 'build-123' } });
  });

  it('should get build info without retry', async () => {
    const buildIds = ['build-123', 'build-456'];
    await wrapper.getBuildInfo(buildIds);

    expect(mockRetryHandler.codeBuildClient.send).toHaveBeenCalledTimes(1);
  });

  it('should stop build without retry', async () => {
    const buildId = 'build-123';
    await wrapper.stopBuild(buildId);

    expect(mockRetryHandler.codeBuildClient.send).toHaveBeenCalledTimes(1);
  });
});