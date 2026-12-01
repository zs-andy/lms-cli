import { createInterface } from 'node:readline/promises';
import { stdin, stderr } from 'node:process';
import { LmsError } from './errors.js';

export const interactive = () => Boolean(stdin.isTTY && stderr.isTTY);
export async function question(message: string, fallback?: string): Promise<string> {
  if (!interactive()) throw new LmsError('INPUT_REQUIRED', 'Complete arguments are required in non-interactive mode; nothing was modified.', 'Run `lms setup --help`, or run `lms setup` in an interactive terminal.');
  const rl = createInterface({ input: stdin, output: stderr });
  try { return (await rl.question(`${message}${fallback ? ` [${fallback}]` : ''}: `)).trim() || fallback || ''; }
  finally { rl.close(); }
}
export async function confirm(message: string) { return /^(y|yes)$/i.test(await question(`${message} [y/N]`)); }
