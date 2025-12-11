/**
 * Setup monitoring dashboards and alarms for the CodeBuild Throttling Solution
 * This function is invoked after deployment to configure CloudWatch monitoring
 */

import { CloudWatchClient, PutDashboardCommand, PutMetricAlarmCommand } from '@aws-sdk/client-cloudwatch';

const cloudwatch = new CloudWatchClient({ region: process.env.AWS_REGION });

/**
 * Setup CloudWatch dashboard for monitoring
 */
async function setupDashboard() {
  const stage = process.env.STAGE || 'dev';
  const serviceName = process.env.SERVICE_NAME || 'codebuild-service';
  const region = process.env.AWS_REGION || 'eu-west-1';
  
  const dashboardBody = {
    widgets: [
      {
        type: 'metric',
        x: 0,
        y: 0,
        width: 12,
        height: 6,
        properties: {
          metrics: [
            ['AWS/Lambda', 'Invocations', 'FunctionName', `${serviceName}-${stage}-buildRequest`],
            ['.', 'Errors', '.', '.'],
            ['.', 'Duration', '.', '.'],
            ['.', 'Throttles', '.', '.']
          ],
          period: 300,
          stat: 'Sum',
          region: region,
          title: 'Build Request Lambda Metrics',
          yAxis: {
            left: {
              min: 0
            }
          }
        }
      },
      {
        type: 'metric',
        x: 12,
        y: 0,
        width: 12,
        height: 6,
        properties: {
          metrics: [
            ['AWS/Lambda', 'Invocations', 'FunctionName', `${serviceName}-${stage}-queueProcessor`],
            ['.', 'Errors', '.', '.'],
            ['.', 'Duration', '.', '.'],
            ['.', 'ConcurrentExecutions', '.', '.']
          ],
          period: 300,
          stat: 'Sum',
          region: region,
          title: 'Queue Processor Lambda Metrics',
          yAxis: {
            left: {
              min: 0
            }
          }
        }
      },
      {
        type: 'metric',
        x: 0,
        y: 6,
        width: 12,
        height: 6,
        properties: {
          metrics: [
            ['AWS/SQS', 'ApproximateNumberOfVisibleMessages', 'QueueName', `${serviceName}-build-queue-${stage}`],
            ['.', 'NumberOfMessagesSent', '.', '.'],
            ['.', 'NumberOfMessagesReceived', '.', '.'],
            ['.', 'NumberOfMessagesDeleted', '.', '.']
          ],
          period: 300,
          stat: 'Sum',
          region: region,
          title: 'SQS Queue Metrics',
          yAxis: {
            left: {
              min: 0
            }
          }
        }
      },
      {
        type: 'metric',
        x: 12,
        y: 6,
        width: 12,
        height: 6,
        properties: {
          metrics: [
            ['AWS/SQS', 'ApproximateNumberOfVisibleMessages', 'QueueName', `${serviceName}-build-dlq-${stage}`],
            ['CodeBuild/ThrottlingSolution', 'ThrottlingEvents', 'Service', serviceName],
            ['.', 'RetryAttempts', '.', '.'],
            ['.', 'SuccessfulRetries', '.', '.']
          ],
          period: 300,
          stat: 'Sum',
          region: region,
          title: 'Dead Letter Queue & Custom Metrics',
          yAxis: {
            left: {
              min: 0
            }
          }
        }
      },
      {
        type: 'log',
        x: 0,
        y: 12,
        width: 24,
        height: 6,
        properties: {
          query: `SOURCE '/aws/lambda/${serviceName}-${stage}-buildRequest'\n| SOURCE '/aws/lambda/${serviceName}-${stage}-queueProcessor'\n| SOURCE '/aws/lambda/${serviceName}-${stage}-webhookHandler'\n| fields @timestamp, @message\n| filter @message like /ERROR/\n| sort @timestamp desc\n| limit 100`,
          region: region,
          title: 'Recent Errors Across All Functions',
          view: 'table'
        }
      }
    ]
  };

  const command = new PutDashboardCommand({
    DashboardName: `${serviceName}-${stage}-monitoring`,
    DashboardBody: JSON.stringify(dashboardBody)
  });

  try {
    await cloudwatch.send(command);
    console.log(`Dashboard created successfully: ${serviceName}-${stage}-monitoring`);
  } catch (error) {
    console.error('Failed to create dashboard:', error);
    throw error;
  }
}

/**
 * Setup CloudWatch alarms for critical metrics
 */
async function setupAlarms() {
  const stage = process.env.STAGE || 'dev';
  const serviceName = process.env.SERVICE_NAME || 'codebuild-service';
  const snsTopicArn = process.env.SNS_TOPIC_ARN;
  
  const alarms = [
    {
      AlarmName: `${serviceName}-${stage}-high-error-rate`,
      AlarmDescription: 'High error rate detected in Lambda functions',
      MetricName: 'Errors',
      Namespace: 'AWS/Lambda',
      Statistic: 'Sum',
      Period: 300,
      EvaluationPeriods: 2,
      Threshold: stage === 'prod' ? 10 : 5,
      ComparisonOperator: 'GreaterThanThreshold',
      Dimensions: [
        {
          Name: 'FunctionName',
          Value: `${serviceName}-${stage}-buildRequest`
        }
      ],
      AlarmActions: snsTopicArn ? [snsTopicArn] : [],
      TreatMissingData: 'notBreaching'
    },
    {
      AlarmName: `${serviceName}-${stage}-queue-depth`,
      AlarmDescription: 'High queue depth detected',
      MetricName: 'ApproximateNumberOfVisibleMessages',
      Namespace: 'AWS/SQS',
      Statistic: 'Average',
      Period: 300,
      EvaluationPeriods: 2,
      Threshold: stage === 'prod' ? 100 : 50,
      ComparisonOperator: 'GreaterThanThreshold',
      Dimensions: [
        {
          Name: 'QueueName',
          Value: `${serviceName}-build-queue-${stage}`
        }
      ],
      AlarmActions: snsTopicArn ? [snsTopicArn] : [],
      TreatMissingData: 'notBreaching'
    },
    {
      AlarmName: `${serviceName}-${stage}-dlq-messages`,
      AlarmDescription: 'Messages detected in dead letter queue',
      MetricName: 'ApproximateNumberOfVisibleMessages',
      Namespace: 'AWS/SQS',
      Statistic: 'Sum',
      Period: 300,
      EvaluationPeriods: 1,
      Threshold: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      Dimensions: [
        {
          Name: 'QueueName',
          Value: `${serviceName}-build-dlq-${stage}`
        }
      ],
      AlarmActions: snsTopicArn ? [snsTopicArn] : [],
      TreatMissingData: 'notBreaching'
    }
  ];

  for (const alarm of alarms) {
    try {
      const command = new PutMetricAlarmCommand(alarm);
      await cloudwatch.send(command);
      console.log(`Alarm created successfully: ${alarm.AlarmName}`);
    } catch (error) {
      console.error(`Failed to create alarm ${alarm.AlarmName}:`, error);
      // Continue with other alarms even if one fails
    }
  }
}

/**
 * Main setup function
 */
export const setupMonitoring = async (event, context) => {
  console.log('Setting up monitoring for CodeBuild Throttling Solution...');
  console.log('Event:', JSON.stringify(event, null, 2));
  console.log('Context:', JSON.stringify(context, null, 2));
  
  try {
    await setupDashboard();
    await setupAlarms();
    
    const result = {
      statusCode: 200,
      body: JSON.stringify({
        message: 'Monitoring setup completed successfully',
        timestamp: new Date().toISOString(),
        stage: process.env.STAGE,
        region: process.env.AWS_REGION
      })
    };
    
    console.log('Monitoring setup completed successfully');
    return result;
  } catch (error) {
    console.error('Failed to setup monitoring:', error);
    
    const result = {
      statusCode: 500,
      body: JSON.stringify({
        message: 'Failed to setup monitoring',
        error: error.message,
        timestamp: new Date().toISOString(),
        stage: process.env.STAGE,
        region: process.env.AWS_REGION
      })
    };
    
    throw error;
  }
};
        error: error.message,
        timestamp: new Date().toISOString(),
        stage: process.env.STAGE,
        region: process.env.AWS_REGION
      })
    };
    
    return result;
  }
};