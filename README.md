# CodeBuild Service

A serverless solution for handling CodeBuild API throttling using intelligent retry mechanisms and SQS-based queue processing.

## Architecture

This solution provides two complementary approaches:

1. **Immediate Retry Solution**: Exponential backoff retry logic for handling throttling responses
2. **Strategic Queue Solution**: SQS-based event-driven architecture to control API request rates

### System Architecture Flow

```mermaid
graph TB
    subgraph "GitHub"
        GH[GitHub Repository]
        GA[GitHub Actions]
    end
    
    subgraph "AWS Cloud"
        subgraph "API Layer"
            AGW[API Gateway<br/>Custom Domain]
            BR[Build Request Handler<br/>Lambda]
        end
        
        subgraph "Queue Processing"
            SQS[SQS Build Queue]
            DLQ[Dead Letter Queue]
            QP[Queue Processor<br/>Lambda]
        end
        
        subgraph "CodeBuild Integration"
            CB[AWS CodeBuild]
        end
        
        subgraph "Event Processing"
            EB[EventBridge<br/>Custom Bus]
            WH[Webhook Handler<br/>Lambda]
        end
        
        subgraph "Storage & Monitoring"
            DDB1[DynamoDB<br/>Build Tracking]
            DDB2[DynamoDB<br/>Local Events]
            DDB3[DynamoDB<br/>Failed Events]
            CW[CloudWatch<br/>Logs & Metrics]
        end
    end
    
    %% Request Flow
    GH -->|1. Trigger Build| AGW
    AGW -->|2. Route Request| BR
    BR -->|3a. Immediate Retry<br/>(Low Load)| CB
    BR -->|3b. Queue Request<br/>(High Load)| SQS
    SQS -->|4. Process Batch| QP
    QP -->|5. Execute Build| CB
    
    %% Response Flow
    CB -->|6. Build Complete/Failed| EB
    EB -->|7. Route Event| WH
    WH -->|8. Notify Status| GA
    
    %% Error Handling
    SQS -.->|Max Retries| DLQ
    
    %% Data Storage
    BR --> DDB1
    QP --> DDB1
    WH --> DDB2
    BR --> DDB3
    QP --> DDB3
    
    %% Monitoring
    BR --> CW
    QP --> CW
    WH --> CW
    
    %% Styling
    classDef github fill:#f9f9f9,stroke:#333,stroke-width:2px
    classDef aws fill:#ff9900,stroke:#333,stroke-width:2px,color:#fff
    classDef lambda fill:#ff9900,stroke:#333,stroke-width:2px,color:#fff
    classDef storage fill:#3498db,stroke:#333,stroke-width:2px,color:#fff
    classDef queue fill:#e74c3c,stroke:#333,stroke-width:2px,color:#fff
    
    class GH,GA github
    class AGW,CB,EB aws
    class BR,QP,WH lambda
    class DDB1,DDB2,DDB3,CW storage
    class SQS,DLQ queue
```

### Flow Description

1. **GitHub Trigger**: GitHub repository triggers a build request via webhook or API call
2. **API Gateway**: Routes the request to the Build Request Handler Lambda
3. **Smart Routing**: 
   - **Low Load**: Direct execution with exponential backoff retry
   - **High Load**: Queue the request in SQS for rate-limited processing
4. **Queue Processing**: SQS triggers the Queue Processor Lambda in batches
5. **CodeBuild Execution**: Lambda functions call AWS CodeBuild API with throttling protection
6. **Event Notification**: CodeBuild completion triggers EventBridge custom event
7. **Webhook Delivery**: EventBridge routes to Webhook Handler Lambda
8. **GitHub Notification**: Webhook Handler notifies GitHub Actions of build status

### Key Components

- **API Gateway**: Custom domain with CORS support for external integrations
- **Lambda Functions**: Three specialized handlers for different responsibilities
- **SQS Queues**: Primary queue with dead letter queue for failed messages
- **EventBridge**: Custom event bus for decoupled event processing
- **DynamoDB**: Three tables for build tracking, event storage, and failure analysis
- **CloudWatch**: Comprehensive logging and monitoring across all components

## Project Structure

```
codebuild-service/
├── serverless.yml              # Main serverless configuration
├── package.json               # Node.js dependencies and ESM config
├── vitest.config.js           # Testing configuration
├── src/
│   ├── handlers/              # Lambda function handlers
│   ├── lib/                   # Shared libraries
│   └── schemas/               # Data models and validation
├── tests/                     # Property-based and unit tests
└── resources/                 # CloudFormation resources
    ├── sqs-queues.yml
    ├── eventbridge.yml
    └── iam-roles.yml
```

## Prerequisites

- Node.js 22.x or later
- AWS CLI configured with appropriate permissions
- Serverless Framework CLI

## Dependencies

This project uses AWS SDK v3 which is available in the Lambda runtime environment by default for Node.js 22.x. The AWS SDK dependencies are included in devDependencies for local development and testing only.

## Installation

```bash
# Install dependencies
npm install

# Install Serverless Framework globally (if not already installed)
npm install -g serverless

# Copy environment configuration
cp .env.example .env
# Edit .env with your specific configuration values
```

## Configuration

### Environment Variables

The service uses environment variables for configuration. Copy `.env.example` to `.env` and update with your values:

```bash
cp .env.example .env
```

Key configuration options:
- **AWS_REGION**: AWS region for deployment
- **STAGE**: Deployment stage (dev/staging/prod)
- **MAX_RETRY_ATTEMPTS**: Maximum retry attempts for throttled requests
- **MAX_CONCURRENT_BUILDS**: Maximum concurrent builds per region
- **RATE_LIMIT_PER_MINUTE**: Rate limit for API calls per minute
- **LOG_LEVEL**: Logging level (debug/info/warn/error)

### Deployment Stages

The service supports multiple deployment stages with different configurations:

- **dev**: Lower limits for development testing
- **staging**: Medium limits for staging environment
- **prod**: Higher limits for production workloads

Environment variables are automatically configured based on the deployment stage and can be overridden via the `.env` file for local development.

### Custom Domain Setup

The service includes support for custom domains using Route53. Before deploying:

1. Update the domain names in `serverless.yml` under `custom.domainConfig`
2. Replace `yourdomain.com` with your actual Route53 hosted zone domain
3. Create the custom domain before first deployment:

```bash
# Create domain for development
npm run domain:create:dev

# Create domain for production
npm run domain:create:prod
```

**Note**: Domain creation can take 20-40 minutes as it provisions CloudFront distributions and SSL certificates.

## Deployment

### First Time Setup with Custom Domain

```bash
# 1. Create the custom domain (takes 20-40 minutes)
npm run domain:create:dev

# 2. Deploy the service
npm run deploy:dev
```

### Regular Deployment

```bash
# Deploy to development stage
npm run deploy:dev

# Deploy to production stage
npm run deploy:prod

# Deploy with custom stage and region
serverless deploy --stage staging --region eu-west-1
```

### Domain Management

```bash
# Create custom domain
npm run domain:create:dev
npm run domain:create:prod

# Delete custom domain (when no longer needed)
npm run domain:delete:dev
npm run domain:delete:prod
```

## Testing

```bash
# Run all tests once
npm test

# Run tests in watch mode
npm run test:watch

# Run tests with coverage
npm run test:coverage
```

## Local Development

```bash
# Start serverless offline for local testing
npm run offline
```

## API Endpoints

After deployment, the following endpoints will be available:

- `POST /build-request` - Submit a new build request
- `GET /build-status/{id}` - Get build status
- `DELETE /build/{id}` - Cancel a build

## Monitoring

The service includes comprehensive CloudWatch logging and metrics:

- Lambda function logs
- SQS queue metrics
- EventBridge event tracking
- Custom application metrics

## Environment Variables

Key environment variables configured automatically:

- `BUILD_QUEUE_URL` - SQS queue URL for build requests
- `BUILD_DLQ_URL` - Dead letter queue URL
- `EVENT_BUS_NAME` - EventBridge custom event bus name
- `MAX_RETRY_ATTEMPTS` - Maximum retry attempts for throttled requests
- `MAX_CONCURRENT_BUILDS` - Maximum concurrent builds per region
- `RATE_LIMIT_PER_MINUTE` - Rate limit for API calls per minute

## Cleanup

```bash
# Remove the deployed service
npm run remove
```

## License

MIT