import { existsSync } from 'node:fs';
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

/** Files whose header this process has already claimed. Shared by every chain in the process. */
const headed = new Set<string>();

/** The last queued write per file: writes to one file run strictly in order. */
const queue = new Map<string, Promise<void>>();

/**
 * Appends `line` to a CSV, writing `header` first if the file is new. The header is claimed
 * synchronously, so two chains starting the same day's file at once can't both write it, and
 * writes to one file are queued, so no row can land before the header.
 */
export function appendCsv(file: string, header: string, line: string): Promise<void> {
  let head = '';
  if (!headed.has(file)) {
    headed.add(file);
    if (!existsSync(file)) head = header.endsWith('\n') ? header : `${header}\n`;
  }
  const write = async () => {
    await mkdir(dirname(file), { recursive: true });
    await appendFile(file, head + line);
  };
  // Run after the previous write to this file, whether it succeeded or not.
  const next = (queue.get(file) ?? Promise.resolve()).then(write, write);
  const tail = next.catch(() => {});
  queue.set(file, tail);
  void tail.then(() => {
    if (queue.get(file) === tail) queue.delete(file);
  });
  return next;
}
