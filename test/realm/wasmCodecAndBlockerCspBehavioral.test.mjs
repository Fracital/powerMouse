import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

function loadTs(relPath) {
	const result = esbuild.buildSync({
		entryPoints: [path.join(root, relPath)],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', result.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('wasm/codec falls back to JS, shares backend first-wins, and drops trapping backend', () => {
	const { codecInModule, forbidCodecModule, openText, sealText, shareCodec } =
		loadTs('src/wasm/codec.ts');

	assert.equal(codecInModule(), false);
	const sealed = sealText(
		'https://example.com/path?a=1',
		0x12345678,
		0x9abcdef0,
	);
	assert.equal(
		openText(sealed, 0x12345678, 0x9abcdef0),
		'https://example.com/path?a=1',
	);
	assert.equal(openText('not-a-valid-seal', 0x12345678, 0x9abcdef0), null);

	let calls = 0;
	const fake = {
		build: 'test',
		seal: (text) => {
			calls++;
			if (text === 'boom') throw new Error('wasm trap');
			return `fake:${text}`;
		},
		open: (text) => (text.startsWith('fake:') ? text.slice(5) : null),
	};
	assert.equal(
		shareCodec(() => fake),
		true,
	);
	assert.equal(
		shareCodec(() => fake),
		false,
	);
	assert.equal(codecInModule(), true);
	assert.equal(sealText('ok', 1, 2), 'fake:ok');
	assert.equal(openText('fake:ok', 1, 2), 'ok');
	assert.equal(calls, 1);

	const fallback = sealText('boom', 1, 2);
	assert.equal(openText(fallback, 1, 2), 'boom');
	assert.equal(codecInModule(), false);

	forbidCodecModule();
	assert.equal(codecInModule(), false);
});

test('blocker/csp carriedCsp and withWorkerSource filter unsafe directives and preserve worker route', () => {
	const { carriedCsp, withWorkerSource } = loadTs('src/blocker/csp.ts');

	assert.equal(
		carriedCsp(
			"worker-src 'none'; img-src 'none'; script-src https://evil.test",
		),
		"worker-src 'none'; img-src 'none'",
	);
	assert.equal(
		carriedCsp(
			"frame-ancestors 'none'; sandbox allow-scripts; report-uri /r; upgrade-insecure-requests",
		),
		'upgrade-insecure-requests',
	);
	assert.equal(
		carriedCsp("script-src 'self' 'unsafe-inline' 'unsafe-eval'"),
		"script-src 'self' 'unsafe-inline' 'unsafe-eval'",
	);
	assert.equal(
		carriedCsp("script-src 'self' 'unsafe-inline' 'unsafe-eval' 'nonce-abc'"),
		null,
	);
	assert.equal(carriedCsp("connect-src 'none'"), null);
	assert.equal(
		carriedCsp(
			"connect-src 'self' https:; default-src * 'unsafe-inline' 'unsafe-eval'",
		),
		"connect-src 'self' https:; default-src * 'unsafe-inline' 'unsafe-eval'",
	);

	const workerUrl = 'https://proxy.test/sw-worker.js';
	assert.equal(
		withWorkerSource("img-src 'none',  style-src 'self' ", workerUrl),
		"img-src 'none', style-src 'self'",
	);
	assert.equal(
		withWorkerSource("worker-src 'none' blob:", workerUrl),
		`worker-src blob: ${workerUrl}`,
	);
	assert.equal(
		withWorkerSource(
			"default-src 'self' 'unsafe-inline' 'unsafe-eval'",
			workerUrl,
		),
		`default-src 'self' 'unsafe-inline' 'unsafe-eval'; worker-src 'self' 'unsafe-inline' 'unsafe-eval' ${workerUrl}`,
	);
	assert.equal(
		withWorkerSource(`worker-src 'self' ${workerUrl}`, workerUrl),
		`worker-src 'self' ${workerUrl}`,
	);
});
