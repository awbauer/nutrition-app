/**
 * Prints a map of the code from each source file's header docblock: one line per file, its path
 * and the docblock's first line. The map is built from the code, so it can't go stale.
 *
 *   npm run map                  # every file
 *   npm run map -- weight        # files whose path or summary mentions "weight"
 *   npm run map -- web/src/components  # a term with a slash matches paths only
 *   npm run map -- --full foods  # the whole header, not just the first line
 *   npm run check:headers        # CI: fail when a source file has no header docblock
 *
 * A header is a /** … *\/ block at the very top of the file, before any import.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const ROOTS = ['src', 'web/src', 'scripts'];
const SKIP = [/\/generated\//, /\.d\.ts$/, /^src\/worker\/data\//];

const args = process.argv.slice(2);
const check = args.includes('--check');
const full = args.includes('--full');
const terms = args.filter((a) => !a.startsWith('--')).map((t) => t.toLowerCase());

const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', ...ROOTS], { encoding: 'utf8' })
  .split('\n')
  .filter((f) => /\.(ts|tsx|mjs)$/.test(f) && !SKIP.some((re) => re.test(f)));

/** The header's lines with the comment markers removed, or null when the file doesn't start with one. */
function header(file) {
  const m = /^\s*\/\*\*([\s\S]*?)\*\//.exec(readFileSync(file, 'utf8'));
  if (!m) return null;
  const lines = m[1].split('\n').map((l) => l.replace(/^\s*\* ?/, '').trimEnd());
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  if (!lines.length) return null;
  // A one-line `/** text */` header keeps the space after the opening marker.
  lines[0] = lines[0].trim();
  return lines;
}

const missing = [];
for (const f of files) {
  const h = header(f);
  if (!h) {
    missing.push(f);
    continue;
  }
  if (check) continue;
  const text = h.join(' ').toLowerCase();
  // A term with a slash is a path (`web/src/components`); others match the path or the header.
  if (terms.length && !terms.every((t) => f.toLowerCase().includes(t) || (!t.includes('/') && text.includes(t)))) continue;
  if (full) console.log(`${f}\n${h.map((l) => `  ${l}`).join('\n')}\n`);
  else console.log(`${f} — ${h[0]}`);
}

if (check && missing.length) {
  console.error(`These files need a header docblock (a /** … */ block before the imports saying what the file owns):\n${missing.map((f) => `  ${f}`).join('\n')}`);
  process.exit(1);
}
