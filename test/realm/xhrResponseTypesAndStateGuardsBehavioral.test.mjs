import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w552-beh-'));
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

function sendAndWait(xhr) {
	return new Promise((resolve, reject) => {
		xhr.onloadend = () => resolve();
		xhr.onerror = () => reject(new Error('xhr error'));
		xhr.send();
	});
}

test('VirtualXMLHttpRequest enforces responseType guards and parses json/blob/arraybuffer', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.equal(mod.VirtualXMLHttpRequest.UNSENT, 0);
		assert.equal(mod.VirtualXMLHttpRequest.OPENED, 1);
		assert.equal(mod.VirtualXMLHttpRequest.HEADERS_RECEIVED, 2);
		assert.equal(mod.VirtualXMLHttpRequest.LOADING, 3);
		assert.equal(mod.VirtualXMLHttpRequest.DONE, 4);

		const make = (body, ct = 'application/json') =>
			new mod.VirtualXMLHttpRequest({
				transport: async () =>
					new Response(body, {
						status: 200,
						headers: { 'content-type': ct },
					}),
			});

		// Invalid responseType is ignored.
		const xJson = make('{"ok":true}');
		assert.ok(xJson.upload instanceof mod.VirtualXMLHttpRequestUpload);
		xJson.responseType = 'json';
		xJson.responseType = 'bogus';
		assert.equal(xJson.responseType, 'json');
		xJson.open('GET', 'https://app.example/data');
		await sendAndWait(xJson);
		assert.deepEqual(xJson.response, { ok: true });
		assert.throws(
			() => xJson.responseText,
			(err) =>
				err instanceof mod.VirtualDOMException &&
				err.name === 'InvalidStateError',
		);
		assert.throws(
			() => {
				xJson.responseType = 'text';
			},
			(err) =>
				err instanceof mod.VirtualDOMException &&
				err.name === 'InvalidStateError',
		);

		// Invalid JSON body yields null response.
		const xBadJson = make('{not-json');
		xBadJson.responseType = 'json';
		xBadJson.open('GET', 'https://app.example/bad');
		await sendAndWait(xBadJson);
		assert.equal(xBadJson.response, null);

		// ArrayBuffer responseType.
		const xAb = make('abcd', 'text/plain');
		xAb.responseType = 'arraybuffer';
		xAb.open('GET', 'https://app.example/ab');
		await sendAndWait(xAb);
		assert.ok(xAb.response instanceof ArrayBuffer);
		assert.equal(new TextDecoder().decode(xAb.response), 'abcd');

		// Blob responseType with overrideMimeType.
		const xBlob = make('hi', 'text/plain');
		xBlob.overrideMimeType('text/csv');
		xBlob.responseType = 'blob';
		xBlob.open('GET', 'https://app.example/b');
		await sendAndWait(xBlob);
		assert.ok(xBlob.response instanceof mod.VirtualBlob);
		assert.equal(xBlob.response.type, 'text/csv');
		assert.equal(await xBlob.response.text(), 'hi');
	} finally {
		await cleanup();
	}
});
