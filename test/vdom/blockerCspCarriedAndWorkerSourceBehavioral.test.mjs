import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBlockerCsp() {
	const result = await esbuild.build({
		entryPoints: ['src/blocker/csp.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('carriedCsp keeps safe directives and drops refused or proxy-breaking ones', async () => {
	const { carriedCsp } = await loadBlockerCsp();

	assert.equal(
		carriedCsp("worker-src 'none'; img-src 'none'"),
		"worker-src 'none'; img-src 'none'",
	);
	assert.equal(
		carriedCsp('upgrade-insecure-requests; block-all-mixed-content'),
		'upgrade-insecure-requests; block-all-mixed-content',
	);
	assert.equal(
		carriedCsp(
			"frame-ancestors 'none'; sandbox allow-scripts; report-uri https://r.example",
		),
		null,
	);
	// Host-named directive is dropped
	assert.equal(carriedCsp('script-src https://example.com'), null);
	// Script directive requires 'unsafe-inline', 'unsafe-eval', and 'self' or *, with no nonce/hash/strict-dynamic
	assert.equal(
		carriedCsp("script-src 'self' 'unsafe-inline' 'unsafe-eval'"),
		"script-src 'self' 'unsafe-inline' 'unsafe-eval'",
	);
	assert.equal(
		carriedCsp(
			"script-src 'self' 'unsafe-inline' 'unsafe-eval' 'nonce-abc123'",
		),
		null,
	);
	assert.equal(carriedCsp("script-src 'self' 'unsafe-inline'"), null);
	// connect-src must reach 'self' or *
	assert.equal(carriedCsp("connect-src 'none'"), null);
	assert.equal(
		carriedCsp("connect-src 'self' data:"),
		"connect-src 'self' data:",
	);
	assert.equal(carriedCsp('connect-src *'), 'connect-src *');
	// Comma-joined policies
	assert.equal(
		carriedCsp("worker-src 'none', sandbox, img-src data:"),
		"worker-src 'none', img-src data:",
	);
});

test('withWorkerSource adds the proxy worker route per policy fallback order', async () => {
	const { withWorkerSource } = await loadBlockerCsp();
	const src = 'https://proxy.example/stomp/w.js';

	// Policy without worker/child/script/default directives stays trimmed
	assert.equal(
		withWorkerSource("  img-src 'none' , font-src 'none'  ", src),
		"img-src 'none', font-src 'none'",
	);
	// worker-src 'none' replaces 'none' with source
	assert.equal(
		withWorkerSource("worker-src 'none'; img-src 'none'", src),
		`img-src 'none'; worker-src ${src}`,
	);
	// Avoids duplicating source if already present
	assert.equal(
		withWorkerSource(`worker-src 'self' ${src}`, src),
		`worker-src 'self' ${src}`,
	);
	// Falls back to child-src/script-src/default-src in priority order
	assert.equal(
		withWorkerSource(
			"default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'",
			src,
		),
		`default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; worker-src 'self' 'unsafe-inline' 'unsafe-eval' ${src}`,
	);
});
