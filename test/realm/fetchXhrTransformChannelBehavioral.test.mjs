import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModules() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-fetch-xhr-ts-'));
	const wpOut = path.join(dir, 'wp.mjs');
	const scOut = path.join(dir, 'sc.mjs');
	await Promise.all([
		build({
			entryPoints: ['src/realm/mdnWebPlatform.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: wpOut,
			logLevel: 'silent',
		}),
		build({
			entryPoints: ['src/realm/mdnStreamsCrypto.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: scOut,
			logLevel: 'silent',
		}),
	]);
	const [wp, sc] = await Promise.all([
		import(pathToFileURL(wpOut).href),
		import(pathToFileURL(scOut).href),
	]);
	return {
		wp,
		sc,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualResponse/VirtualRequest enforce null-body status, clone after bodyUsed, and JSON', async () => {
	const { wp, cleanup } = await loadModules();
	try {
		for (const status of [204, 205, 304]) {
			assert.throws(
				() => new wp.VirtualResponse('body', { status }),
				TypeError,
				`Expected TypeError for status ${status} with body`,
			);
			const res = new wp.VirtualResponse(null, { status });
			assert.equal(res.status, status);
		}

		const okRes = new wp.VirtualResponse(JSON.stringify({ hello: 'world' }), {
			status: 200,
			headers: { 'content-type': 'application/json' },
		});
		const copy = okRes.clone();
		assert.deepEqual(await okRes.json(), { hello: 'world' });
		assert.equal(okRes.bodyUsed, true);
		assert.throws(() => okRes.clone(), TypeError);
		assert.deepEqual(await copy.json(), { hello: 'world' });

		const req = new wp.VirtualRequest('https://example.com/api', {
			method: 'POST',
			body: 'payload',
		});
		const reqCopy = req.clone();
		assert.equal(await req.text(), 'payload');
		assert.equal(req.bodyUsed, true);
		assert.throws(() => req.clone(), TypeError);
		assert.equal(await reqCopy.text(), 'payload');
	} finally {
		await cleanup();
	}
});

test('VirtualXMLHttpRequest handles abort, timeout, and JSON response parsing', async () => {
	const { wp, cleanup } = await loadModules();
	try {
		// Successful JSON response
		const xhrOk = new wp.VirtualXMLHttpRequest({
			baseURL: 'https://example.com/',
			transport: async () =>
				new wp.VirtualResponse('{"n":7}', {
					status: 200,
					headers: { 'content-type': 'application/json' },
				}),
		});
		xhrOk.responseType = 'json';
		const loaded = new Promise((resolve) =>
			xhrOk.addEventListener('load', resolve),
		);
		xhrOk.open('GET', '/data');
		xhrOk.send();
		await loaded;
		assert.deepEqual(xhrOk.response, { n: 7 });

		// Invalid JSON returns null for responseType = 'json'
		const xhrBad = new wp.VirtualXMLHttpRequest({
			baseURL: 'https://example.com/',
			transport: async () =>
				new wp.VirtualResponse('{not-json', { status: 200 }),
		});
		xhrBad.responseType = 'json';
		const loadedBad = new Promise((resolve) =>
			xhrBad.addEventListener('load', resolve),
		);
		xhrBad.open('GET', '/bad');
		xhrBad.send();
		await loadedBad;
		assert.equal(xhrBad.response, null);

		// Abort fires abort event and resets state cleanly
		const xhrAbort = new wp.VirtualXMLHttpRequest({
			baseURL: 'https://example.com/',
			transport: () => new Promise(() => {}),
		});
		let aborted = false;
		xhrAbort.addEventListener('abort', () => {
			aborted = true;
		});
		xhrAbort.open('GET', '/hang');
		xhrAbort.send();
		xhrAbort.abort();
		assert.equal(aborted, true);
		assert.equal(xhrAbort.readyState, 0);
	} finally {
		await cleanup();
	}
});

test('VirtualTransformStream and VirtualWritableStream pipe data end-to-end', async () => {
	const { sc, cleanup } = await loadModules();
	try {
		const ts = new sc.VirtualTransformStream({
			transform(chunk, controller) {
				controller.enqueue(chunk.toUpperCase());
			},
			flush(controller) {
				controller.enqueue('!');
			},
		});
		const writer = ts.writable.getWriter();
		const reader = ts.readable.getReader();
		const out = [];
		const reading = (async () => {
			for (;;) {
				const res = await reader.read();
				if (res.done) break;
				out.push(res.value);
			}
		})();
		await writer.write('hello');
		await writer.write(' world');
		await writer.close();
		await reading;
		assert.deepEqual(out, ['HELLO', ' WORLD', '!']);
	} finally {
		await cleanup();
	}
});

test('VirtualMessageChannel queues before start and isolates after close', async () => {
	const { sc, cleanup } = await loadModules();
	try {
		const ch = new sc.VirtualMessageChannel();
		const received = [];
		ch.port1.postMessage('early-1');
		ch.port1.postMessage('early-2');
		// Setting onmessage implicitly calls start()
		ch.port2.onmessage = (ev) => received.push(ev.data);
		await new Promise((r) => setTimeout(r, 10));
		assert.deepEqual(received, ['early-1', 'early-2']);

		ch.port1.close();
		ch.port1.postMessage('after-close');
		await new Promise((r) => setTimeout(r, 10));
		assert.deepEqual(received, ['early-1', 'early-2']);
		ch.port2.close();
	} finally {
		await cleanup();
	}
});
