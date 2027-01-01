import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadBeaconRelay() {
	const entry = path.join(ROOT, 'src/inject/dom/beaconRelay.ts');
	const result = await esbuild.build({
		stdin: {
			contents: `export { relayBeacon } from ${JSON.stringify(entry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

const tagOf = (v) => Object.prototype.toString.call(v).slice(8, -1);

test('src/inject/dom/beaconRelay.ts handles payload types, CORS modes, quota, keepalive, and settlement', async () => {
	const { relayBeacon } = await loadBeaconRelay();

	const via = {};
	const own = { bytes: 0 };
	const relayed = new WeakMap();
	const calls = [];
	const deferred = [];

	const makeFetch = () => (url, init) => {
		calls.push({ url, init });
		return new Promise((resolve, reject) => {
			deferred.push({ resolve, reject });
		});
	};
	const send = (data) =>
		relayBeacon({
			own,
			relayed,
			via,
			url: 'https://beacon.example/collect',
			data,
			tagOf,
			fetch: makeFetch(),
		});

	// Stream and SharedArrayBuffer return null (left to browser)
	assert.equal(send(new ReadableStream()), null);
	assert.equal(send(new SharedArrayBuffer(8)), null);
	assert.equal(calls.length, 0);

	// Null payload -> 0 bytes, no-cors, keepalive=true
	assert.equal(send(null), true);
	assert.equal(calls.at(-1).init.mode, 'no-cors');
	assert.equal(calls.at(-1).init.keepalive, true);
	assert.equal(own.bytes, 0);
	deferred.pop().resolve(new Response(null));
	await Promise.resolve();

	// Non-safelisted Blob -> cors
	const jsonBlob = new Blob(['{}'], { type: 'application/json' });
	assert.equal(send(jsonBlob), true);
	assert.equal(calls.at(-1).init.mode, 'cors');
	assert.equal(own.bytes, 2);
	assert.equal(relayed.get(via), 2);
	// Reject settles quota back to 0
	deferred.pop().reject(new Error('net'));
	await new Promise((r) => queueMicrotask(r));
	assert.equal(own.bytes, 0);
	assert.equal(relayed.get(via), 0);

	// Safelisted Blob with parameter -> no-cors
	assert.equal(
		send(new Blob(['hi'], { type: 'text/plain; charset=utf-8' })),
		true,
	);
	assert.equal(calls.at(-1).init.mode, 'no-cors');
	deferred.pop().resolve(new Response('ok'));
	await new Promise((r) => queueMicrotask(r));

	// Ancestor quota full -> keepalive=false while own quota still fits
	relayed.set(via, 65536);
	assert.equal(send(new Uint8Array(4)), true);
	assert.equal(calls.at(-1).init.keepalive, false);
	assert.equal(own.bytes, 4);
	assert.equal(relayed.get(via), 65536);
	deferred.pop().resolve(new Response('ok'));
	await new Promise((r) => queueMicrotask(r));
	assert.equal(own.bytes, 0);
	assert.equal(relayed.get(via), 65536);
	relayed.set(via, 0);

	// Exceeding document 65536 quota returns false without calling fetch
	const before = calls.length;
	assert.equal(send(new ArrayBuffer(65537)), false);
	assert.equal(calls.length, before);

	// UTF-8 string counts bytes (é = 2, 中 = 3, 🚀 = 4)
	assert.equal(send('\u00e9\u4e2d\ud83d\ude80'), true);
	assert.equal(own.bytes, 9);
	deferred.pop().resolve(new Response('ok'));
	await new Promise((r) => queueMicrotask(r));
	assert.equal(own.bytes, 0);

	// URLSearchParams and FormData
	assert.equal(send(new URLSearchParams({ a: '1' })), true);
	assert.equal(calls.at(-1).init.mode, 'no-cors');
	assert.equal(own.bytes, 3);
	deferred.pop().resolve(new Response('ok'));
	await new Promise((r) => queueMicrotask(r));

	const fd = new FormData();
	fd.append('k\n', 'line1\nline2');
	assert.equal(send(fd), true);
	assert.equal(calls.at(-1).init.mode, 'no-cors');
	assert.ok(own.bytes > 100);
	deferred.pop().resolve(new Response('ok'));
	await new Promise((r) => queueMicrotask(r));
	assert.equal(own.bytes, 0);
});
