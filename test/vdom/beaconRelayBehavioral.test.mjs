import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function bundleAndImport(entryFile) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(root, entryFile)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		`#${Math.random()}`;
	return import(dataUrl);
}

const tagOf = (v) => Object.prototype.toString.call(v).slice(8, -1);

test('dom/beaconRelay: refuses streams/SABs, picks CORS mode, and tracks quotas', async () => {
	const { relayBeacon } = await bundleAndImport(
		'src/inject/dom/beaconRelay.ts',
	);
	const via = {};
	const own = { bytes: 0 };
	const relayed = new WeakMap();
	const calls = [];
	const pending = [];
	const fetch = (url, init) =>
		new Promise((resolve, reject) => {
			calls.push({ url, init });
			pending.push({ resolve, reject });
		});

	// Unsupported payloads return null.
	assert.equal(
		relayBeacon({
			own,
			relayed,
			via,
			url: 'https://a.test/b',
			data: new ReadableStream(),
			tagOf,
			fetch,
		}),
		null,
	);
	assert.equal(
		relayBeacon({
			own,
			relayed,
			via,
			url: 'https://a.test/b',
			data: new SharedArrayBuffer(8),
			tagOf,
			fetch,
		}),
		null,
	);
	assert.equal(calls.length, 0);

	// Text payload uses no-cors and updates own + shared quotas.
	assert.equal(
		relayBeacon({
			own,
			relayed,
			via,
			url: 'https://a.test/text',
			data: 'hi',
			tagOf,
			fetch,
		}),
		true,
	);
	assert.equal(calls[0].init.mode, 'no-cors');
	assert.equal(calls[0].init.keepalive, true);
	assert.equal(own.bytes, 2);
	assert.equal(relayed.get(via), 2);

	// Non-safelisted Blob switches to cors mode.
	assert.equal(
		relayBeacon({
			own,
			relayed,
			via,
			url: 'https://a.test/json',
			data: new Blob(['{"a":1}'], { type: 'application/json' }),
			tagOf,
			fetch,
		}),
		true,
	);
	assert.equal(calls[1].init.mode, 'cors');
	assert.equal(own.bytes, 9);

	// Exceeding document quota returns false without sending.
	assert.equal(
		relayBeacon({
			own,
			relayed,
			via,
			url: 'https://a.test/big',
			data: new Uint8Array(65536),
			tagOf,
			fetch,
		}),
		false,
	);
	assert.equal(calls.length, 2);

	// Exceeding ancestor shared quota sends with keepalive=false.
	relayed.set(via, 65530);
	assert.equal(
		relayBeacon({
			own,
			relayed,
			via,
			url: 'https://a.test/nokeep',
			data: '1234567890',
			tagOf,
			fetch,
		}),
		true,
	);
	assert.equal(calls[2].init.keepalive, false);

	// Settling decrements own.bytes and keepalive shared quota.
	pending[0].resolve(new Response('ok'));
	pending[1].reject(new Error('net'));
	pending[2].resolve(new Response('ok'));
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(own.bytes, 0);
	assert.equal(relayed.get(via), 65521);
});
