import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return await import(url);
}

test('windowURL resolves registered routes, skips special schemes, and clears cache on replace', async () => {
	const { addWindowRoutes, windowURL } = await loadModule(
		'src/server/windowURLs.ts',
	);

	// Before any route reader is registered, everything returns null.
	assert.equal(windowURL('https://proxy.test/stomp/a/page'), null);

	addWindowRoutes('/stomp/a/', (url) => {
		if (!url.startsWith('https://proxy.test/stomp/a/')) return undefined;
		if (url.endsWith('/bad')) return 'not a valid url';
		return 'https://example.com/v1';
	});

	assert.equal(windowURL(''), null);
	assert.equal(windowURL('about:blank'), null);
	assert.equal(windowURL('blob:https://proxy.test/123'), null);
	assert.equal(windowURL('https://proxy.test/other'), null);
	assert.equal(windowURL('https://proxy.test/stomp/a/bad'), null);
	assert.equal(
		windowURL('https://proxy.test/stomp/a/page')?.href,
		'https://example.com/v1',
	);

	// Replacing the reader for the same directory invalidates cached lookups.
	addWindowRoutes('/stomp/a/', (url) => {
		if (!url.startsWith('https://proxy.test/stomp/a/')) return undefined;
		return 'https://example.com/v2';
	});
	assert.equal(
		windowURL('https://proxy.test/stomp/a/page')?.href,
		'https://example.com/v2',
	);
});

test('carriedCsp filters unsafe directives and withWorkerSource injects worker route', async () => {
	const { carriedCsp, withWorkerSource } =
		await loadModule('src/blocker/csp.ts');

	assert.equal(
		carriedCsp(
			"sandbox allow-scripts; script-src https://evil.test; script-src 'self' 'unsafe-inline' 'unsafe-eval' 'nonce-abc'; connect-src 'none'; img-src 'none'; worker-src 'none'",
		),
		"img-src 'none'; worker-src 'none'",
	);

	assert.equal(
		carriedCsp(
			"script-src 'self' 'unsafe-inline' 'unsafe-eval'; report-uri /csp",
		),
		"script-src 'self' 'unsafe-inline' 'unsafe-eval'",
	);

	assert.equal(
		carriedCsp('sandbox allow-same-origin; frame-ancestors https://a.test'),
		null,
	);

	const workerUrl = 'https://proxy.test/stomp/sealed.js';
	assert.equal(
		withWorkerSource("img-src 'none', font-src 'self'", workerUrl),
		"img-src 'none', font-src 'self'",
	);
	assert.equal(
		withWorkerSource("worker-src 'none'", workerUrl),
		`worker-src ${workerUrl}`,
	);
	assert.equal(
		withWorkerSource(
			"script-src 'self' 'unsafe-inline' 'unsafe-eval'",
			workerUrl,
		),
		`script-src 'self' 'unsafe-inline' 'unsafe-eval'; worker-src 'self' 'unsafe-inline' 'unsafe-eval' ${workerUrl}`,
	);
	assert.equal(
		withWorkerSource("default-src 'self' https://cdn.test", workerUrl),
		`default-src 'self' https://cdn.test; worker-src 'self' https://cdn.test ${workerUrl}`,
	);
});
