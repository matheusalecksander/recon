# 10. Web app

- Status: accepted
- Date: 2026-12-18

## Context

The API, worker and WebSocket were usable only through curl. The project needs a front end that a finance analyst can use without reading the README: start a reconciliation with two files and the contract fees, watch it run, and work through what did not match. It runs locally like the rest (no hosting), with the demo users of [ADR 5](0005-simplified-authentication.md).

## Decision

**Stack.** `apps/web` is a Vite + React + TypeScript single-page app with React Router. The only other runtime dependencies are `lucide-react` (icons) and `@fontsource/schibsted-grotesk` (the font, self-hosted so the app works offline). No CSS framework, state library, data-fetching library or chart library: the screens are three, the state is one job at a time, and the charts are a few bars, columns and a donut drawn with SVG and CSS. Styles are plain CSS with the design tokens as custom properties.

**One origin.** In development the Vite server proxies `/api/*` to the API, WebSocket upgrades included, so the API needs no CORS. File uploads go straight from the browser to S3 with the presigned URLs ([ADR 4](0004-direct-upload-with-presigned-urls.md)); the URLs sign only the host, so the browser's own `Content-Type` does not break the signature, and SeaweedFS already answers the CORS preflight. Uploads use `XMLHttpRequest` because `fetch` reports no upload progress.

**Authentication.** The sidebar switches between the two demo users; the choice is kept in `localStorage` and every request carries its bearer token. Switching reloads the app, since the other user's job ids are 404s. The CSV report is downloaded with `fetch` and a blob, because a plain link cannot send the header. The WebSocket sends the token as its first message, as the API expects.

**Checking files before upload.** The browser reads the header line, counts the rows and shows the first sales rows, so a wrong file is caught before anything is sent. The rules follow the worker: the header must match exactly and in order, CRLF is accepted (the worker's line reader drops `\r`), and a BOM is rejected (the worker would see it glued to the first column). A file with only a header is rejected too, which is stricter than the worker. Fees are typed as percentages with a comma ("2,49") and converted to basis points with integer arithmetic; they can be prefilled from the previous job or loaded from the generator's `contract.json`.

**Live progress.** A hook follows the job over the WebSocket, applies the `snapshot` and `progress` events, and reconnects with backoff (0.5 s doubling to 5 s) on an abnormal close. Events are at most once ([ADR 8](0008-real-time-progress-with-listen-notify.md)), so a reconnect relies on the new snapshot. The API reports row counters, not batches, so the lot grid is derived from them: a file of _n_ rows has ⌈_n_ / 1,000⌉ lots, and lot _k_ is done once _k_ × 1,000 rows are read. The activity list shows only what the page saw, with times relative to when the job was queued; steps that happened before the page opened carry no time. When the job ends, the page swaps to the result in place.

**Result.** It needs aggregates the API did not have, so the summary computed at the end of matching gained the sales period, matched/pending/mismatched counts for each file, and totals by brand and by due date; discrepancy items gained the sale's brand, modality and dates, and the list accepts an NSU filter. The table pages with the existing cursor and keeps a stack of cursors to go back. The due-date chart groups by day, week or month so it stays readable whatever the span.

**Language.** The interface is in Brazilian Portuguese, the users' language; code, comments and docs stay in English. Money is formatted from integer cents without passing through a float ([ADR 2](0002-money-as-integer-cents.md)).

**Design.** The layout is in [`docs/design/recon.pen`](../design/recon.pen) (Pencil): a dense dark dashboard, graphite with an emerald accent and red only for what did not match. The recurring element is the pair of bars, sales and statement on the same scale, which shows at a glance how the two files relate.

## Alternatives considered

- **Next.js or another framework with a server:** nothing here needs server rendering, and it would be one more server to run locally.
- **A component or CSS framework:** faster to start, but generic-looking, and the token set is small enough to write by hand.
- **A chart library:** four simple charts do not justify the size and the styling fight.
- **Polling instead of the WebSocket:** simpler, but the WebSocket already exists and the job takes seconds, so polling would either miss the run or hammer the API.
- **Per-batch progress from the API:** an exact lot map, but it means storing and pushing state per batch. The counters already say enough.
- **Validating files only on the server:** the worker still validates every row; the browser check just avoids uploading a wrong file and waiting to find out.

## Consequences

- `pnpm --filter @recon/web dev` serves the app on port 5173; the API must run on port 3000.
- There is no production build setup (static hosting plus a reverse proxy for `/api`): the project runs locally only.
- The layout targets desktop. Below 1,240 px the grids reflow to two columns; phones are not supported.
- ~~The front copies the brand, modality and header lists from `packages/core`, because importing the package would pull in the AWS SDK. A change to the file format must update both.~~ Superseded by [ADR 11](0011-code-organization.md): the front imports them from `@recon/core/domain`.
- A failed upload followed by a retry creates a new job; the abandoned one stays in `awaiting_upload`.
