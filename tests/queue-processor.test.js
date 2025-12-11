import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { QueueProcessor, handler } from '../src/handlers/queue-processor.js';

// Mock AWS SDK clients
vi.mock('@aws-sdk/client-sqs', () => {
  const MockSQSClient = function() {
    return {
      send: vi.fn()
    };
  };
  
  return {
    SQSClient: MockSQSClient,
    DeleteMessageCommand: function(input) { return { input }; },
    ChangeMessageVisibilityCommand: function(input) { return { input }; },
    SendMessageCommand: function(input) { return { input }; }
  };
});

vi.mock('@aws-sdk/client-eventbridge', () => {
  const MockEventBridgeClient = function() {
    return {
      send: vi.fn()
    };
  };
  
  return {
    EventBridgeClient: MockEventBridgeClient,
    PutEventsCommand: function(input) { return { input }; }
  };
});

vi.mock('../src/lib/retry-handler.js', () => ({
  CodeBuildClientWrapper: function() {
    return {
      startBuild: vi.fn()
    };
  }
}));

vi.mock('../src/lib/event-publisher.js', () => ({
  EventPublisher: function() {
    return {
      publishBuildStartedEvent: vi.fn()
    };
  }
}));

vi.mock('../src/lib/config.js', () => ({
  getConfig: vi.fn(() => ({
    region: 'eu-west-1',
    buildQueueUrl: 'https://sqs.eu-west-1.amazonaws.com/123456789012/test-queue',
    buildDlqUrl: 'https://sqs.eu-west-1.amazonaws.com/123456789012/test-dlq',
    eventBusName: 'test-event-bus',
    functionName: 'test-function',
    maxConcurrentBuilds: 5,
    rateLimitPerMinute: 10,
    maxReceiveCount: 3
  })),
  validateConfig: vi.fn(() => [])
}));

describe('QueueProcessor', () => {
  let processor;
  let mockSqsClient;
  let mockEventBridgeClient;
  let mockCodeBuildClient;

  beforeEach(() => {
    vi.clearAllMocks();
    processor = new QueueProcessor();
    mockSqsClient = processor.sqsClient;
    mockEventBridgeClient = processor.eventBridgeClient;
    mockCodeBuildClient = processor.codeBuildClient;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('processBatch', () => {
    it('should process SQS batch messages successfully', async () => {
      const mockBuildResponse = {
        build: {
          id: 'build-123',
          startTime: new Date().toISOString()
        }
      };

      mockCodeBuildClient.startBuild.mockResolvedValue(mockBuildResponse);

      const sqsEvent = {
        Records: [
          {
            messageId: 'msg-123',
            receiptHandle: 'receipt-123',
            body: JSON.stringify({
              buildRequest: {
                projectName: 'test-project',
                correlationId: 'corr-123'
              }
            }),
            attributes: {
              ApproximateReceiveCount: '1'
            },
            messageAttributes: {}
          }
        ]
      };

      // Mock the EventPublisher
      processor.eventPublisher.publishBuildStartedEvent.mockResolvedValue({
        success: true,
        eventId: 'event-123'
      });

      const result = await processor.processBatch(sqsEvent);

      expect(result.batchItemFailures).toHaveLength(0);
      expect(mockCodeBuildClient.startBuild).toHaveBeenCalledTimes(1);
      expect(processor.eventPublisher.publishBuildStartedEvent).toHaveBeenCalledTimes(1);
    });

    it('should handle rate limiting by deferring messages', async () => {
      // Set up processor to be at rate limit
      processor.processedCount = processor.config.rateLimitPerMinute;
      processor.processingStartTime = Date.now();

      mockSqsClient.send.mockResolvedValue({});

      const sqsEvent = {
        Records: [
          {
            messageId: 'msg-123',
            receiptHandle: 'receipt-123',
            body: JSON.stringify({
              buildRequest: {
                projectName: 'test-project',
                correlationId: 'corr-123'
              }
            }),
            attributes: {
              ApproximateReceiveCount: '1'
            },
            messageAttributes: {}
          }
        ]
      };

      const result = await processor.processBatch(sqsEvent);

      expect(result.batchItemFailures).toHaveLength(1);
      expect(result.batchItemFailures[0].itemIdentifier).toBe('msg-123');
      expect(mockSqsClient.send).toHaveBeenCalledTimes(1); // Visibility timeout extension
    });

    it('should detect duplicate requests', async () => {
      const sqsEvent = {
        Records: [
          {
            messageId: 'msg-123',
            receiptHandle: 'receipt-123',
            body: JSON.stringify({
              buildRequest: {
                projectName: 'test-project',
                correlationId: 'corr-123'
              }
            }),
            attributes: {
              ApproximateReceiveCount: '1'
            },
            messageAttributes: {
              ProcessingStatus: {
                stringValue: 'PROCESSING'
              },
              ProcessedBy: {
                stringValue: 'other-function'
              },
              ProcessingTimestamp: {
                stringValue: new Date().toISOString()
              }
            }
          }
        ]
      };

      const result = await processor.processBatch(sqsEvent);

      expect(result.batchItemFailures).toHaveLength(0);
      expect(mockCodeBuildClient.startBuild).not.toHaveBeenCalled();
    });

    it('should send messages to DLQ after max retries', async () => {
      const error = new Error('Build failed');
      mockCodeBuildClient.startBuild.mockRejectedValue(error);
      mockSqsClient.send.mockResolvedValue({});

      const sqsEvent = {
        Records: [
          {
            messageId: 'msg-123',
            receiptHandle: 'receipt-123',
            body: JSON.stringify({
              buildRequest: {
                projectName: 'test-project',
                correlationId: 'corr-123'
              }
            }),
            attributes: {
              ApproximateReceiveCount: '3' // At max receive count
            },
            messageAttributes: {}
          }
        ]
      };

      const result = await processor.processBatch(sqsEvent);

      expect(result.batchItemFailures).toHaveLength(1);
      expect(mockSqsClient.send).toHaveBeenCalledTimes(1); // DLQ send
    });
  });

  describe('_canProcessMessage', () => {
    it('should allow processing when within limits', () => {
      processor.processedCount = 5;
      processor.activeBuilds = new Set(['build-1', 'build-2']);

      const canProcess = processor._canProcessMessage();

      expect(canProcess).toBe(true);
    });

    it('should deny processing when rate limit exceeded', () => {
      processor.processedCount = processor.config.rateLimitPerMinute;
      processor.processingStartTime = Date.now();

      const canProcess = processor._canProcessMessage();

      expect(canProcess).toBe(false);
    });

    it('should deny processing when concurrency limit exceeded', () => {
      processor.processedCount = 1;
      processor.activeBuilds = new Set(['build-1', 'build-2', 'build-3', 'build-4', 'build-5']);

      const canProcess = processor._canProcessMessage();

      expect(canProcess).toBe(false);
    });

    it('should reset counter after time window', () => {
      processor.processedCount = processor.config.rateLimitPerMinute;
      processor.processingStartTime = Date.now() - 70000; // 70 seconds ago

      const canProcess = processor._canProcessMessage();

      expect(canProcess).toBe(true);
      expect(processor.processedCount).toBe(0);
    });
  });

  describe('_isDuplicateRequest', () => {
    it('should detect duplicate when processing by another instance', async () => {
      const record = {
        messageAttributes: {
          ProcessingStatus: {
            stringValue: 'PROCESSING'
          },
          ProcessedBy: {
            stringValue: 'other-function'
          },
          ProcessingTimestamp: {
            stringValue: new Date().toISOString()
          }
        }
      };

      const isDuplicate = await processor._isDuplicateRequest(record, 'corr-123');

      expect(isDuplicate).toBe(true);
    });

    it('should not detect duplicate when processing by same instance', async () => {
      const record = {
        messageAttributes: {
          ProcessingStatus: {
            stringValue: 'PROCESSING'
          },
          ProcessedBy: {
            stringValue: processor.config.functionName
          },
          ProcessingTimestamp: {
            stringValue: new Date().toISOString()
          }
        }
      };

      const isDuplicate = await processor._isDuplicateRequest(record, 'corr-123');

      expect(isDuplicate).toBe(false);
    });

    it('should not detect duplicate when processing timestamp is old', async () => {
      const oldTimestamp = new Date(Date.now() - 10 * 60 * 1000).toISOString(); // 10 minutes ago

      const record = {
        messageAttributes: {
          ProcessingStatus: {
            stringValue: 'PROCESSING'
          },
          ProcessedBy: {
            stringValue: 'other-function'
          },
          ProcessingTimestamp: {
            stringValue: oldTimestamp
          }
        }
      };

      const isDuplicate = await processor._isDuplicateRequest(record, 'corr-123');

      expect(isDuplicate).toBe(false);
    });
  });
});

describe('Lambda Handler', () => {
  it('should handle SQS events successfully', async () => {
    // Mock the startBuild method to return a proper response
    const mockBuildResponse = {
      build: {
        id: 'build-123',
        startTime: new Date().toISOString()
      }
    };

    // Create a new processor instance for this test
    const testProcessor = new QueueProcessor();
    testProcessor.codeBuildClient.startBuild.mockResolvedValue(mockBuildResponse);
    testProcessor.eventPublisher.publishBuildStartedEvent.mockResolvedValue({ success: true, eventId: 'event-123' });

    const event = {
      Records: [
        {
          messageId: 'msg-123',
          receiptHandle: 'receipt-123',
          body: JSON.stringify({ buildRequest: { projectName: 'test', correlationId: 'corr-123' } }),
          attributes: {
            ApproximateReceiveCount: '1'
          },
          messageAttributes: {}
        }
      ]
    };

    const result = await testProcessor.processBatch(event);

    expect(result.batchItemFailures).toHaveLength(0);
  });

  it('should handle errors gracefully', async () => {
    const event = {
      Records: [
        {
          messageId: 'msg-123',
          body: 'invalid-json'
        }
      ]
    };

    const context = {
      awsRequestId: 'req-123',
      functionName: 'test-function'
    };

    const result = await handler(event, context);

    // Should return all messages as failed for retry
    expect(result.batchItemFailures).toHaveLength(1);
    expect(result.batchItemFailures[0].itemIdentifier).toBe('msg-123');
  });
});