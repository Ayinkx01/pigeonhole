/** Rebuilds contract/pigeonhole.wasm. Needs Rust and Stellar CLI v30 or later. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, WASM_PATH } from '../src/config.ts';

const contractDir = join(ROOT, 'contract');
execFileSync(
  process.env.STELLAR_CLI ?? 'stellar',
  ['contract', 'build', '--locked', '--optimize', '--out-dir', contractDir],
  { cwd: contractDir, stdio: 'inherit' },
);
const wasm = readFileSync(WASM_PATH);
console.log(`${wasm.length} bytes, sha256 ${createHash('sha256').update(wasm).digest('hex')}`);
