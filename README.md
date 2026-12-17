# recon

Asynchronous reconciliation of card transactions: acquirer file vs. bank statement (up to 100k rows).

Status: work in progress. Only the project skeleton exists so far.

## Run locally

Prerequisites: Node 24, pnpm, Docker.

```sh
docker compose up -d --wait   # Postgres, S3 (SeaweedFS), SQS (ElasticMQ)
pnpm i
cp .env.example .env
pnpm migrate                      # creates tables and two demo users
pnpm --filter @recon/api dev      # http://localhost:3000/health
pnpm --filter @recon/worker dev
```

Sample data (100k rows, seeded, with an answer key): `pnpm generate --sales 100000 --seed 42 --out data/`. Formats: [docs/file-formats.md](docs/file-formats.md).

## Upload flow

Demo users (dev only, see [ADR 5](docs/adr/0005-simplified-authentication.md)): `alice` with token `alice-dev-token`, `bob` with token `bob-dev-token`.

```sh
pnpm generate --sales 1000 --seed 1 --out data/
AUTH="Authorization: Bearer alice-dev-token"
curl -s -X POST localhost:3000/jobs -H "$AUTH" -H 'content-type: application/json' \
  -d "{\"contract\": $(cat data/contract.json)}" > job.json     # 201: id + presigned PUT URLs
curl -X PUT --data-binary @data/sales.csv "$(jq -r .uploads.sales.url job.json)"
curl -X PUT --data-binary @data/bank.csv  "$(jq -r .uploads.bank.url job.json)"
curl -X POST -H "$AUTH" localhost:3000/jobs/$(jq -r .id job.json)/start   # queued, once
curl -H "$AUTH" localhost:3000/jobs/$(jq -r .id job.json)
```

## Scripts

| Script                  | What it does                                  |
| ----------------------- | --------------------------------------------- |
| `pnpm format`           | Format with Biome                             |
| `pnpm lint`             | Biome check                                   |
| `pnpm typecheck`        | `tsc --noEmit` in every package               |
| `pnpm migrate`          | Apply SQL migrations (`apps/api/migrations`)  |
| `pnpm test`             | Unit tests                                    |
| `pnpm test:integration` | Integration tests (needs `docker compose up`) |

The AWS SDK reads its endpoints from `AWS_ENDPOINT_URL_S3` and `AWS_ENDPOINT_URL_SQS`;
remove them from the env to run against real AWS.
