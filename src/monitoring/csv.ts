import { existsSync } from 'node:fs';
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

/** Files whose header this process has already claimed. Shared by every chain in the process. */
const headed = new Set<string>();

/**
 * Appends `line` to a CSV, writing `header` first if the file is new. The header is claimed
 * synchronously, so two chains starting the same day's file at once can't both write it.
 */
export async function appendCsv(file: string, header: string, line: string): Promise<void> {
  let head = '';
  if (!headed.has(file)) {
    headed.add(file);
    if (!existsSync(file)) head = header.endsWith('\n') ? header : `${header}\n`;
  }
  await mkdir(dirname(file), { recursive: true });
  await appendFile(file, head + line);
}
