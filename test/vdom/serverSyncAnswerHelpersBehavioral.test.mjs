import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadSync() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { syncAnswers, registerXhr } from './src/server/Sync.ts';
				export { default as GenericCodec } from './src/Codecs.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('Sync registerXhr answers ?n/?a probes and clamps wait, plus syncPart rejects bad input', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const { syncAnswers, registerXhr, GenericCodec } = await loadSync();

	const routes = new Map();
	const router = { routes };
	const codec = new GenericCodec('');
	const saved = [];

	assert.equal(syncAnswers(), undefined);
	registerXhr(router, codec, undefined, (v) => saved.push(v));

	const findHandler = (path) => {
		for (const [pattern, fn] of routes) {
			if (pattern instanceof RegExp ? pattern.test(path) : pattern === path) {
				return fn;
			}
		}
		return undefined;
	};

	const syncPartHandler = findHandler('/syncPart');
	assert.equal(typeof syncPartHandler, 'function');

	// Invalid JSON and missing/non-array payloads return 400
	const badJson = await syncPartHandler(
		new Request('https://proxy.example/syncPart', {
			method: 'POST',
			body: '{bad',
		}),
	);
	assert.equal(badJson.status, 400);

	const badArr = await syncPartHandler(
		new Request('https://proxy.example/syncPart', {
			method: 'POST',
			body: JSON.stringify(['only-one']),
		}),
	);
	assert.equal(badArr.status, 400);

	// Unknown key returns 404
	const miss = await syncPartHandler(
		new Request('https://proxy.example/syncPart', {
			method: 'POST',
			body: JSON.stringify(['missing-key', 0]),
		}),
	);
	assert.equal(miss.status, 404);

	// XHR ?n sets reached=false; ?a sets reached=true (sticky) and returns empty body for missing id
	const xhrHandler = findHandler('/xhr');
	assert.equal(typeof xhrHandler, 'function');

	const nRes = await xhrHandler(
		new Request('https://proxy.example/xhr?n'),
		new URL('https://proxy.example/xhr?n'),
		{},
	);
	assert.equal(nRes.status, 204);
	assert.equal(syncAnswers(), false);
	assert.deepEqual(saved, [false]);

	const aRes = await xhrHandler(
		new Request('https://proxy.example/xhr?a=missing&w=0'),
		new URL('https://proxy.example/xhr?a=missing&w=0'),
		{},
	);
	assert.equal(aRes.status, 200);
	assert.equal(await aRes.text(), '');
	assert.equal(syncAnswers(), true);
	assert.deepEqual(saved, [false, true]);

	// Once true, ?n does not flip syncAnswers back to false
	await xhrHandler(
		new Request('https://proxy.example/xhr?n'),
		new URL('https://proxy.example/xhr?n'),
		{},
	);
	assert.equal(syncAnswers(), true);
});
