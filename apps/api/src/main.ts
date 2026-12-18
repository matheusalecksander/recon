import { loadConfig } from '@recon/core/infra';
import { buildApp } from './app.ts';

const config = loadConfig();
const app = buildApp(config);

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => void app.close());
}

await app.listen({ port: config.PORT, host: '0.0.0.0' });
