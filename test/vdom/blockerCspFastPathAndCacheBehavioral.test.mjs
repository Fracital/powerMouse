import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const built = await esbuild.build({
	entryPoints: ['src/blocker/csp.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { carriedCsp, withWorkerSource } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('carriedCsp and withWorkerSource fast scanning and caching preserve exact whitespace, filtering, and worker-src semantics', () => {
	const raw =
		"sandbox allow-scripts; worker-src 'none';  script-src\t'self'  'unsafe-inline' 'unsafe-eval'; img-src * data:, default-src 'self' 'unsafe-inline' 'unsafe-eval'";
	const expected =
		"worker-src 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; img-src * data:, default-src 'self' 'unsafe-inline' 'unsafe-eval'";
	assert.equal(carriedCsp(raw), expected);
	// Second call hits bounded cache
	assert.equal(carriedCsp(raw), expected);
	assert.equal(carriedCsp('sandbox allow-scripts; report-uri /r'), null);
	assert.equal(
		carriedCsp('upgrade-insecure-requests; block-all-mixed-content'),
		'upgrade-insecure-requests; block-all-mixed-content',
	);

	// Evict past 64 cached entries cleanly
	for (let i = 0; i < 80; i++) {
		assert.equal(
			carriedCsp(`worker-src 'none'; img-src 'self' data:`),
			"worker-src 'none'; img-src 'self' data:",
		);
		assert.equal(
			carriedCsp(`frame-ancestors 'none'; nonce-${i} 'self'`),
			`nonce-${i} 'self'`,
		);
	}

	const src = 'https://proxy.example/w.js';
	assert.equal(
		withWorkerSource("img-src 'self' data: , frame-src 'none'", src),
		"img-src 'self' data:, frame-src 'none'",
	);
	assert.equal(
		withWorkerSource(
			"worker-src 'none'; img-src 'self', script-src 'self' 'unsafe-inline' 'unsafe-eval'",
			src,
		),
		`img-src 'self'; worker-src ${src}, script-src 'self' 'unsafe-inline' 'unsafe-eval'; worker-src 'self' 'unsafe-inline' 'unsafe-eval' ${src}`,
	);
});
