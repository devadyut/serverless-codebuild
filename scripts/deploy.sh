#!/bin/bash

# CodeBuild Throttling Solution Deployment Script
# Usage: ./scripts/deploy.sh [stage] [region]

set -e

# Default values
STAGE=${1:-dev}
REGION=${2:-eu-west-1}
VERBOSE=${VERBOSE:-false}

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

# Logging functions
log_info() {
    echo -e "${BLUE}[INFO]${NC} $1"
}

log_success() {
    echo -e "${GREEN}[SUCCESS]${NC} $1"
}

log_warning() {
    echo -e "${YELLOW}[WARNING]${NC} $1"
}

log_error() {
    echo -e "${RED}[ERROR]${NC} $1"
}

# Validate inputs
validate_stage() {
    case $STAGE in
        dev|staging|prod)
            log_info "Deploying to stage: $STAGE"
            ;;
        *)
            log_error "Invalid stage: $STAGE. Must be one of: dev, staging, prod"
            exit 1
            ;;
    esac
}

# Check prerequisites
check_prerequisites() {
    log_info "Checking prerequisites..."
    
    # Check Node.js version
    if ! command -v node &> /dev/null; then
        log_error "Node.js is not installed"
        exit 1
    fi
    
    NODE_VERSION=$(node --version | cut -d'v' -f2 | cut -d'.' -f1)
    if [ "$NODE_VERSION" -lt 22 ]; then
        log_error "Node.js version 22 or higher is required. Current version: $(node --version)"
        exit 1
    fi
    
    # Check AWS CLI
    if ! command -v aws &> /dev/null; then
        log_error "AWS CLI is not installed"
        exit 1
    fi
    
    # Check Serverless Framework
    if ! command -v serverless &> /dev/null; then
        log_warning "Serverless Framework not found globally. Installing..."
        npm install -g serverless@4
    fi
    
    # Verify AWS credentials
    if ! aws sts get-caller-identity &> /dev/null; then
        log_error "AWS credentials not configured or invalid"
        exit 1
    fi
    
    log_success "Prerequisites check passed"
}

# Install dependencies
install_dependencies() {
    log_info "Installing dependencies..."
    npm ci
    log_success "Dependencies installed"
}

# Run tests
run_tests() {
    log_info "Running tests..."
    
    # Run unit tests
    if npm run test:unit; then
        log_success "Unit tests passed"
    else
        log_error "Unit tests failed"
        exit 1
    fi
    
    # Run property-based tests
    if npm run test:property; then
        log_success "Property-based tests passed"
    else
        log_error "Property-based tests failed"
        exit 1
    fi
}

# Validate serverless configuration
validate_serverless() {
    log_info "Validating serverless configuration..."
    
    if serverless print --stage "$STAGE" --region "$REGION" > /dev/null; then
        log_success "Serverless configuration is valid"
    else
        log_error "Serverless configuration validation failed"
        exit 1
    fi
}

# Deploy the service
deploy_service() {
    log_info "Deploying to $STAGE environment in $REGION region..."
    
    DEPLOY_ARGS="--stage $STAGE --region $REGION"
    
    if [ "$VERBOSE" = "true" ]; then
        DEPLOY_ARGS="$DEPLOY_ARGS --verbose"
    fi
    
    if serverless deploy $DEPLOY_ARGS; then
        log_success "Deployment completed successfully"
    else
        log_error "Deployment failed"
        exit 1
    fi
}

# Setup monitoring
setup_monitoring() {
    log_info "Setting up monitoring and dashboards..."
    
    if serverless invoke --function setupMonitoring --stage "$STAGE" --region "$REGION"; then
        log_success "Monitoring setup completed"
    else
        log_warning "Monitoring setup failed, but deployment was successful"
    fi
}

# Run post-deployment tests
run_post_deployment_tests() {
    log_info "Running post-deployment tests..."
    
    export STAGE="$STAGE"
    export AWS_REGION="$REGION"
    
    case $STAGE in
        dev)
            if npm run test:integration; then
                log_success "Integration tests passed"
            else
                log_warning "Integration tests failed"
            fi
            ;;
        staging)
            if npm run test:smoke; then
                log_success "Smoke tests passed"
            else
                log_warning "Smoke tests failed"
            fi
            ;;
        prod)
            if npm run test:health; then
                log_success "Health checks passed"
            else
                log_warning "Health checks failed"
            fi
            ;;
    esac
}

# Display deployment information
display_deployment_info() {
    log_info "Deployment Information:"
    echo "=========================="
    echo "Stage: $STAGE"
    echo "Region: $REGION"
    echo "Service: codebuild-service"
    echo ""
    
    # Get stack outputs
    log_info "Getting stack outputs..."
    serverless info --stage "$STAGE" --region "$REGION"
}

# Main deployment flow
main() {
    log_info "Starting deployment of CodeBuild Throttling Solution"
    log_info "Stage: $STAGE, Region: $REGION"
    
    validate_stage
    check_prerequisites
    install_dependencies
    run_tests
    validate_serverless
    deploy_service
    setup_monitoring
    run_post_deployment_tests
    display_deployment_info
    
    log_success "Deployment completed successfully!"
    log_info "You can now test your API endpoints and monitor the service"
}

# Handle script interruption
trap 'log_error "Deployment interrupted"; exit 1' INT TERM

# Run main function
main "$@"