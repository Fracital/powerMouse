import { execFileSync, spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';

const EXT_RE = /\.(?:ts|js|mjs|cjs|json|css|html|md|yml|yaml)$/i;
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
		if (f === 'package-lock.json' || f === 'assets/adblock-resources.json')
			return false;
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

const workers = Math.max(1, Math.min(12, availableParallelism(), files.length));
const chunks = Array.from({ length: workers }, () => []);
for (let i = 0; i < files.length; i++) {
	chunks[i % workers].push(files[i]);
}

const prettierBin = './node_modules/.bin/prettier';
const results = await Promise.all(
	chunks.map(
		(chunk) =>
			new Promise((resolve) => {
				const child = spawn(
					prettierBin,
					[
						'--check',
						'--ignore-path',
						'.prettierignore',
						'--log-level',
						'warn',
						...chunk,
					],
					{ stdio: ['ignore', 'pipe', 'pipe'] },
				);
				let out = '';
				let err = '';
				child.stdout.on('data', (d) => {
					out += d;
				});
				child.stderr.on('data', (d) => {
					err += d;
				});
				child.on('close', (code) => resolve({ code: code ?? 1, out, err }));
			}),
	),
);

let failed = false;
for (const r of results) {
	if (r.code !== 0) {
		failed = true;
		if (r.out) process.stdout.write(r.out);
		if (r.err) process.stderr.write(r.err);
	}
}
process.exit(failed ? 1 : 0);
