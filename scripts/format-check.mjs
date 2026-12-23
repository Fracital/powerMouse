import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';

// Omit json: estrogen fmt sorts JSON object keys alphabetically, which breaks
// order-sensitive maps such as package.json "exports" ("types" before "default").
const EXT_RE = /\.(?:ts|js|mjs|cjs|css|html|md|yml|yaml)$/i;
// @sysce/estrogen@0.5.9-nightly.202612231358.g04d326e fmt parser does not yet
// support ES2025 import attributes (`with { type: 'json' }`) in demo/server.js:225.
const SKIP_FILES = new Set([
	'package-lock.json',
	'assets/adblock-resources.json',
	'demo/server.js',
]);
const SKIP_PREFIXES = [
	'node_modules/',
	'dist/',
	'dist-demo/',
	'build/',
	'lib/',
	'worktrees/',
	'.worktrees/',
	'vendor/',
	'test/out/',
	'test/pages/',
	'test/corpus/sample/',
	'deploy/tor-js/out/',
	'deploy/tor-js/out-upstream/',
	'.claude/',
	'bench/results/',
	'bench/.contenders/',
	'bench/fixtures/',
];

const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' })
	.split('\0')
	.filter((f) => {
		if (!f || !EXT_RE.test(f)) return false;
		if (SKIP_FILES.has(f)) return false;
		if (f.startsWith('test/wpt/')) {
			return (
				f === 'test/wpt/README.md' ||
				f === 'test/wpt/BACKLOG.md' ||
				f === 'test/wpt/refresh.mjs' ||
				f.startsWith('test/wpt/expected/') ||
				f.startsWith('test/wpt/lists/') ||
				f === 'test/wpt/resources/testharnessreport.js' ||
				f === 'test/wpt/resources/testdriver-vendor.js'
			);
		}
		return !SKIP_PREFIXES.some((p) => f.startsWith(p));
	});

if (files.length === 0) process.exit(0);

const writeMode = process.argv.includes('--write');
const estrogenBin = './node_modules/.bin/estrogen';
const modeFlag = writeMode ? '--write' : '--check';
const CHUNK_SIZE = 512;

let failed = false;
for (let i = 0; i < files.length; i += CHUNK_SIZE) {
	const chunk = files.slice(i, i + CHUNK_SIZE);
	const code = await new Promise((resolve) => {
		const child = spawn(estrogenBin, ['fmt', modeFlag, '--quiet', ...chunk], {
			stdio: 'inherit',
		});
		child.on('error', (err) => {
			console.error(`format-check: failed to run estrogen: ${err.message}`);
			resolve(1);
		});
		child.on('close', (c) => resolve(c ?? 1));
	});
	if (code !== 0) failed = true;
}

process.exit(failed ? 1 : 0);
