import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRouter() {
	const result = await esbuild.build({
		entryPoints: ['src/server/Router.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('Router falls back to HTTP 500 when thrown Error has out-of-range or non-finite status', async () => {
	const { default: Router } = await loadRouter();

	for (const badStatus of [0, 100, 199, 600, 999, NaN, Infinity, 404.5]) {
		const router = new Router('/stomp/');
		router.routes.set(/^\/boom$/, () => {
			const err = new Error('boom');
			err.status = badStatus;
			throw err;
		});
		const res = await router.route(
			new Request('https://example.com/stomp/boom'),
		);
		assert.equal(res.status, 500, `expected 500 for status=${badStatus}`);
	}

	const router = new Router('/stomp/');
	router.routes.set(/^\/teapot$/, () => {
		const err = new Error('teapot');
		err.status = 418;
		throw err;
	});
	const ok = await router.route(
		new Request('https://example.com/stomp/teapot'),
	);
	assert.equal(ok.status, 418);
});
