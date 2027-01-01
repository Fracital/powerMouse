import assert from 'node:assert/strict';
import { test } from 'node:test';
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
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('Router dispatches literal prefix routes, strips cache/SRI marks, and returns json responses', async () => {
	const { Router, json } = await loadRouter();
	const router = new Router('/stomp/abc/');

	router.routes.set(/^\/html\//, (_req, url) => new Response(`html:${url}`));
	router.routes.set(/^\/binary\//, (_req, url) => new Response(`bin:${url}`));

	assert.equal(
		router.willRoute('https://host.test/stomp/abc/html/https://example.com/'),
		true,
	);
	assert.equal(
		router.willRoute('https://host.test/other/html/https://example.com/'),
		false,
	);

	const htmlRes = await router.tryRoute(
		new Request('https://host.test/stomp/abc/html/https://example.com/page'),
	);
	assert.equal(await htmlRes.text(), 'html:/html/https://example.com/page');

	// Cache (;m=) and SRI (;sri=) marks are stripped when matching the route bucket.
	const binRes = await router.tryRoute(
		new Request(
			'https://host.test/stomp/abc/binary;m=0123456789abcdef;sri=none/https://example.com/x.png',
		),
	);
	assert.equal(await binRes.text(), 'bin:/binary/https://example.com/x.png');

	const j = json(201, { ok: true });
	assert.equal(j.status, 201);
	assert.equal(j.headers.get('content-type'), 'application/json');
	assert.deepEqual(await j.json(), { ok: true });

	// undefined serializes to JSON null.
	const jNull = json(200, undefined);
	assert.equal(await jNull.json(), null);
});
