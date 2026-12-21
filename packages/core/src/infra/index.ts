// Infrastructure helpers: environment config and AWS clients. The domain lives in ../domain and imports none of this.
import { S3Client } from '@aws-sdk/client-s3';
import { SQSClient } from '@aws-sdk/client-sqs';
import { z } from 'zod';

export { observeQueues } from './queue-depth.ts';

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  S3_BUCKET: z.string().min(1),
  SQS_CHUNKS_QUEUE: z.string().min(1),
  SQS_JOBS_QUEUE: z.string().min(1),
  PORT: z.coerce.number().int().default(3000),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).default(4),
});

export function loadConfig() {
  return schema.parse(process.env);
}

// Region, credentials and AWS_ENDPOINT_URL_S3 / AWS_ENDPOINT_URL_SQS come from the
// standard SDK env vars, so the same code runs locally and on AWS.
// Path-style is needed by SeaweedFS and is also accepted by AWS.
// WHEN_REQUIRED keeps a CRC32 of the empty body out of presigned PUT URLs, which would reject real uploads.
export function createS3() {
  return new S3Client({
    forcePathStyle: true,
    requestChecksumCalculation: 'WHEN_REQUIRED',
  });
}

export function createSqs() {
  return new SQSClient({});
}
