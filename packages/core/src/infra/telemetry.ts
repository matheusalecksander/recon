// Starts OpenTelemetry before the app's own modules load: `node --import @recon/core/telemetry`.
// Off unless OTEL_EXPORTER_OTLP_ENDPOINT is set, so tests and plain runs need no collector.
// Exporters, protocol and service name come from the standard OTEL_* environment variables.
import { register } from 'node:module';

if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
  // The app is ESM: instrumentations can only patch modules loaded through this hook.
  register('@opentelemetry/instrumentation/hook.mjs', import.meta.url);
  const { NodeSDK } = await import('@opentelemetry/sdk-node');
  const { HttpInstrumentation } = await import(
    '@opentelemetry/instrumentation-http'
  );
  const { PgInstrumentation } = await import(
    '@opentelemetry/instrumentation-pg'
  );
  const { AwsInstrumentation } = await import(
    '@opentelemetry/instrumentation-aws-sdk'
  );
  const { PinoInstrumentation } = await import(
    '@opentelemetry/instrumentation-pino'
  );

  const sdk = new NodeSDK({
    instrumentations: [
      new HttpInstrumentation(),
      new PgInstrumentation(),
      // One span per S3 or SQS call instead of an extra HTTP span under each. The SQS part
      // carries the trace context in message attributes, so a job's trace crosses the queue.
      new AwsInstrumentation({ suppressInternalInstrumentation: true }),
      new PinoInstrumentation(), // trace_id and span_id in every log line, and logs to Loki
    ],
  });
  sdk.start();
  // Flush what is still buffered when the process ends on its own (after SIGTERM).
  process.once('beforeExit', () => void sdk.shutdown());
}
