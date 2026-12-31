import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w437-beh-'));
	const out = path.join(dir, 'web.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualXMLHttpRequest enforces header/responseText guards across states and responseTypes', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const xhr = new mod.VirtualXMLHttpRequest({
			baseURL: 'https://api.example/',
			transport: async () =>
				new mod.VirtualResponse('{"a":1}', {
					status: 200,
					headers: { 'content-type': 'application/json' },
				}),
		});

		assert.equal(xhr.getResponseHeader('content-type'), null);
		assert.equal(xhr.getAllResponseHeaders(), '');

		assert.throws(() => xhr.open('BAD METHOD', '/x'), TypeError);

		xhr.open('GET', '/data');
		assert.equal(xhr.readyState, mod.VirtualXMLHttpRequest.OPENED);
		xhr.withCredentials = true;
		assert.equal(xhr.withCredentials, true);
		xhr.responseType = 'json';

		const done = new Promise((r) => xhr.addEventListener('loadend', r));
		xhr.send();
		await done;

		assert.deepEqual(xhr.response, { a: 1 });
		assert.throws(
			() => {
				void xhr.responseText;
			},
			(err) => err.name === 'InvalidStateError',
		);
	} finally {
		await cleanup();
	}
});
