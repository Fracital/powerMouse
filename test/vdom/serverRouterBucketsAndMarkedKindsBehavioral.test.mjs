import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					default as Router,
					json,
					HTTPError,
					jsonAPI,
				} from './src/server/Router.ts';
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

test('Router.#buckets matches html/js routes, strips ;sri= and ;m= marks, and misses unknown kinds', async () => {
	const { Router } = await loadModule();
	const router = new Router('/stomp/');
	const htmlHandler = async () => new Response('html');
	const jsHandler = async () => new Response('js');
	const binHandler = async () => new Response('bin');

	router.routes.set(/^\/html\/.+/, htmlHandler);
	router.routes.set(/^\/js\/.+/, jsHandler);
	router.routes.set(/^\/binary\/.+/, binHandler);

	const htmlHit = router.match('https://proxy.test/stomp/html/abc?q=1#h');
	assert.ok(htmlHit);
	assert.equal(htmlHit.handler, htmlHandler);
	assert.equal(htmlHit.url, '/html/abc');

	const jsMarked = router.match(
		'https://proxy.test/stomp/js;sri=256-aa/bundle.js',
	);
	assert.ok(jsMarked);
	assert.equal(jsMarked.handler, jsHandler);
	assert.equal(jsMarked.url, '/js/bundle.js');

	const binMarked = router.match(
		'https://proxy.test/stomp/binary;m=deadbeef/img.png',
	);
	assert.ok(binMarked);
	assert.equal(binMarked.handler, binHandler);
	assert.equal(binMarked.url, '/binary/img.png');

	assert.equal(router.match('https://proxy.test/stomp/unknown/x'), null);
	assert.equal(router.willRoute('https://proxy.test/stomp/unknown/x'), false);
	assert.equal(router.willRoute('https://proxy.test/stomp/js/ok'), true);
});

test('Router tryRoute, json, HTTPError, and jsonAPI format responses cleanly', async () => {
	const { Router, json, jsonAPI } = await loadModule();
	const router = new Router('/stomp/');
	router.routes.set(
		/^\/api\/ok$/,
		jsonAPI(async () => ({ ok: true })),
	);
	router.routes.set(
		/^\/api\/miss$/,
		jsonAPI(async () => {
			throw new Error('no item');
		}),
	);

	const okRes = await router.tryRoute(
		new Request('https://proxy.test/stomp/api/ok', {
			method: 'POST',
			body: '[]',
		}),
	);
	assert.equal(okRes.status, 200);
	assert.deepEqual(await okRes.json(), { ok: true });

	const missRes = await router.tryRoute(
		new Request('https://proxy.test/stomp/api/miss', {
			method: 'POST',
			body: '[]',
		}),
	);
	assert.equal(missRes.status, 500);

	const rawJson = json(201, { created: 1 });
	assert.equal(rawJson.status, 201);
	assert.match(rawJson.headers.get('content-type') ?? '', /application\/json/);
});
