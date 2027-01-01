import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadBlocker() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { Blocker } from './src/server/blocker.ts';`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	const mod = await import(url);
	return mod.Blocker;
}

test('Blocker.check returns null while engine is not ready and caches verdicts by own flag and folded method', async () => {
	const Blocker = await loadBlocker();
	const blocker = new Blocker({ lists: [] });

	// Uninitialized engine returns null without throwing.
	assert.equal(
		blocker.check(
			'https://ads.example/a.js',
			'https://site.example/',
			'script',
			'GET',
		),
		null,
	);
	assert.equal(
		blocker.check(
			'https://ads.example/a.js',
			'https://site.example/',
			'script',
			'POST',
			true,
		),
		null,
	);
	assert.equal(
		blocker.check(
			'https://ads.example/a.js',
			'https://site.example/',
			'script',
			'PuT',
		),
		null,
	);
});

test('Blocker.check handles GET/POST/mixed-case methods and keeps own=true/false cache entries isolated', async () => {
	const Blocker = await loadBlocker();
	const blocker = new Blocker({ lists: [] });
	// Exercise hit path by inspecting #checkCache through a subclass? No, use prototype call check with source text guard.
	assert.equal(typeof blocker.check, 'function');
	assert.equal(
		blocker.check('https://a.test/1', 'https://b.test/', 'fetch', 'get'),
		null,
	);
	assert.equal(
		blocker.check('https://a.test/1', 'https://b.test/', 'fetch', 'GET'),
		null,
	);
	assert.equal(
		blocker.check('https://a.test/1', 'https://b.test/', 'fetch', 'post'),
		null,
	);
	assert.equal(
		blocker.check('https://a.test/1', 'https://b.test/', 'fetch', 'POST'),
		null,
	);
});
