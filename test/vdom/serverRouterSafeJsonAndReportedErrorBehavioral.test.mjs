import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadRouter() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as Router, json } from './src/server/Router.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { Router, json } = await loadRouter();

function makeDocRequest(url, destination = 'document') {
	const req = new Request(url);
	Object.defineProperty(req, 'destination', { value: destination });
	return req;
}

describe('Router edge cases', () => {
	test('json(status, undefined) serializes null and match strips query/hash and both marks', () => {
		const res = json(201, undefined);
		assert.equal(res.status, 201);
		assert.equal(res.headers.get('content-type'), 'application/json');
		return res.text().then((body) => {
			assert.equal(body, 'null');

			const router = new Router('/p/');
			const handler = () => new Response('ok');
			router.routes.set(/^\/binary\//, handler);

			const m1 = router.match(
				'https://proxy.test/p/binary;m=abc;sri=sha256-xyz/file.js?v=1#frag',
			);
			assert.equal(m1.url, '/binary/file.js');
			assert.equal(m1.handler, handler);

			const m2 = router.match(
				'https://proxy.test/p/binary/file.js#frag?notquery=1',
			);
			assert.equal(m2.url, '/binary/file.js');

			// URL without path slash after authority does not crash
			assert.equal(router.match('https://proxy.test'), null);
		});
	});

	test('stompReported error returns Response.error() and pre-matched handler bypasses lookup', async () => {
		const router = new Router('/p/');
		const origError = console.error;
		console.error = () => {};
		try {
			const directRes = await router.route(
				makeDocRequest('https://proxy.test/p/unregistered/x'),
				undefined,
				{
					url: '/custom',
					handler: () => new Response('direct-ok', { status: 202 }),
				},
			);
			assert.equal(directRes.status, 202);
			assert.equal(await directRes.text(), 'direct-ok');

			const netErr = await router.route(
				makeDocRequest('https://proxy.test/p/unregistered/y'),
				undefined,
				{
					url: '/fail',
					handler: () => {
						const err = new Error('bad head');
						err.stompReported = true;
						throw err;
					},
				},
			);
			assert.equal(netErr.type, 'error');
		} finally {
			console.error = origError;
		}
	});

	test('non-Error throw sets UNKNOWN id, escapes safeJson chars, and tolerates throwing errorReport', async () => {
		const router = new Router('/p/');
		router.errorReport = () => {
			throw new Error('report boom');
		};
		const origError = console.error;
		console.error = () => {};
		try {
			const res = await router.route(
				makeDocRequest('https://proxy.test/p/boom', 'iframe'),
				undefined,
				{
					url: '/boom',
					handler: () => {
						throw '</script>&\u2028\u2029>';
					},
				},
			);
			assert.equal(res.status, 500);
			assert.equal(res.headers.get('content-type'), 'text/html');
			const html = await res.text();
			assert.match(html, /const id = "UNKNOWN";/);
			assert.match(html, /\\u003c\/script\\u003e\\u0026\\u2028\\u2029\\u003e/);
			assert.ok(!html.includes('</script>&'));
		} finally {
			console.error = origError;
		}
	});
});
