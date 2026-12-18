import { expect, test } from 'vitest';
import { FileError, splitLines } from '../../src/split/split.ts';

async function* lines(...l: string[]) {
  yield* l;
}
async function collect(it: AsyncIterable<unknown>) {
  const out = [];
  for await (const b of it) out.push(b);
  return out;
}

test('groups data lines and numbers them from the file line (header = 1)', async () => {
  const batches = await collect(
    splitLines(lines('h', 'a', 'b', 'c', 'd', 'e'), 'h', { maxLines: 2 }),
  );
  expect(batches).toEqual([
    { firstLine: 2, lines: ['a', 'b'] },
    { firstLine: 4, lines: ['c', 'd'] },
    { firstLine: 6, lines: ['e'] },
  ]);
});

test('cuts a batch before it would pass the byte guard', async () => {
  const batches = (await collect(
    splitLines(lines('h', 'aaaa', 'bbbb', 'cc'), 'h', { maxBytes: 8 }),
  )) as { firstLine: number; lines: string[] }[];
  expect(batches.map((b) => b.lines)).toEqual([['aaaa', 'bbbb'], ['cc']]);
  expect(batches[1]?.firstLine).toBe(4);
});

test('header only yields nothing; wrong header, empty file and huge line fail', async () => {
  expect(await collect(splitLines(lines('h'), 'h'))).toEqual([]);
  await expect(collect(splitLines(lines('x', 'a'), 'h'))).rejects.toThrow(
    FileError,
  );
  await expect(collect(splitLines(lines(), 'h'))).rejects.toThrow(FileError);
  await expect(
    collect(splitLines(lines('h', 'aaaaaaaaa'), 'h', { maxBytes: 8 })),
  ).rejects.toThrow(FileError);
});
