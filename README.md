# recon

Asynchronous reconciliation of card transactions: acquirer file vs. bank statement (up to 100k rows).

Status: work in progress. Only the project skeleton exists so far.

## Run locally

Prerequisites: Node 24, pnpm, Docker.

```sh
docker compose up -d --wait   # Postgres, S3 (SeaweedFS), SQS (ElasticMQ)
pnpm i
cp .env.example .env
pnpm --filter @recon/api dev      # http://localhost:3000/health
pnpm --filter @recon/worker dev
```

Sample data (100k rows, seeded, with an answer key): `pnpm generate --sales 100000 --seed 42 --out data/`. Formats: [docs/file-formats.md](docs/file-formats.md).

## Scripts

| Script                  | What it does                                  |
| ----------------------- | --------------------------------------------- |
| `pnpm format`           | Format with Biome                             |
| `pnpm lint`             | Biome check                                   |
| `pnpm typecheck`        | `tsc --noEmit` in every package               |
| `pnpm test`             | Unit tests                                    |
| `pnpm test:integration` | Integration tests (needs `docker compose up`) |

The AWS SDK reads its endpoints from `AWS_ENDPOINT_URL_S3` and `AWS_ENDPOINT_URL_SQS`;
remove them from the env to run against real AWS.
