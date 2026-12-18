# 1. Local AWS emulators: SeaweedFS and ElasticMQ

- Status: accepted
- Date: 2026-12-17

## Context

The pipeline uses S3 for uploaded files and SQS for the work queue and its dead-letter queue. Anyone cloning the repository, and the CI, must be able to run the whole system with `docker compose up`, with no AWS account, no paid plan and no sign-up.

The usual choices no longer meet that:

- **LocalStack** requires an auth token to start since release 2026.03.0, including the free tier.
- **MinIO** stopped publishing official Docker images and binaries for the community edition in October 2025.

## Decision

Run open-source, API-compatible emulators locally:

- **SeaweedFS** (Apache 2.0) with its S3 gateway, for object storage.
- **ElasticMQ** (Apache 2.0), for SQS, including the redrive policy to the dead-letter queue.

The application talks to both through the official AWS SDK v3. The only difference between local and AWS is configuration: endpoint, region and credentials come from environment variables.

## Alternatives considered

- **LocalStack with a free account token:** the closest to real AWS, but every contributor and the CI would need an account and a secret just to run the tests.
- **Moto in server mode:** covers S3 and SQS, but it is a Python test double first; the emulators above behave more like standalone services.
- **Postgres as the queue (e.g. `SELECT … FOR UPDATE SKIP LOCKED`):** fewer moving parts, but the point of the project is to show an SQS-based design that would run unchanged on AWS.

## Consequences

- Zero cost and zero sign-up to run locally and in CI.
- Emulators are not AWS. Differences in edge cases are possible (consistency, visibility timeout precision, error codes), so code must rely only on documented SQS/S3 behaviour, and the README must say the project was not load-tested on real AWS.
- Moving to AWS means changing environment variables, not code.
