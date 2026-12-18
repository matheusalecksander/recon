export interface Batch {
  firstLine: number;
  lines: string[];
}

// A permanent problem with the file itself; retrying the message cannot fix it.
export class FileError extends Error {}

export const MAX_BATCH_LINES = 1000;
// SQS accepts 256 KB per message; stay well below it, the JSON envelope and escaping add overhead.
export const MAX_BATCH_BYTES = 200_000;

// Checks the header, then groups the data lines into batches. `firstLine` is the 1-based
// file line (header = 1) of the batch's first row. Holds one batch in memory at most.
export async function* splitLines(
  lines: AsyncIterable<string>,
  header: string,
  { maxLines = MAX_BATCH_LINES, maxBytes = MAX_BATCH_BYTES } = {},
): AsyncGenerator<Batch> {
  let lineNo = 0;
  let batch: Batch | undefined;
  let bytes = 0;
  for await (const line of lines) {
    lineNo++;
    if (lineNo === 1) {
      if (line !== header) throw new FileError(`unexpected header: "${line}"`);
      continue;
    }
    const size = Buffer.byteLength(line);
    if (size > maxBytes) throw new FileError(`line ${lineNo} is too long`);
    if (batch && (batch.lines.length >= maxLines || bytes + size > maxBytes)) {
      yield batch;
      batch = undefined;
    }
    if (!batch) {
      batch = { firstLine: lineNo, lines: [] };
      bytes = 0;
    }
    batch.lines.push(line);
    bytes += size;
  }
  if (lineNo === 0) throw new FileError('file is empty');
  if (batch) yield batch;
}
