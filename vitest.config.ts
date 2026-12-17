import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['{apps,packages}/*/test/**/*.test.ts'],
          exclude: ['**/*.integration.test.ts'],
        },
      },
      {
        test: {
          name: 'integration',
          include: ['{apps,packages}/*/test/**/*.integration.test.ts'],
          env: { ...loadEnv() },
          // Test files share the SQS queues and drain/purge them, so they cannot overlap.
          fileParallelism: false,
          // Draining the queue long-polls for a second at a time; 5s is too tight on a cold stack.
          testTimeout: 20_000,
        },
      },
    ],
  },
});

// Dev defaults from .env.example, so tests need no setup beyond `docker compose up`.
function loadEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync('.env.example', 'utf8').split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m?.[1] && m[2] !== undefined) out[m[1]] = process.env[m[1]] ?? m[2];
  }
  return out;
}
