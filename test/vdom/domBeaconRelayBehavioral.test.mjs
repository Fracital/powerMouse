import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleBeaconRelay() {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, 'src/inject/dom/beaconRelay.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const tagOf = (v) => Object.prototype.toString.call(v).slice(8, -1);

function makeRelay({
	via = {},
	url = 'https://app.test/beacon',
	fetchImpl,
} = {}) {
	const calls = [];
	const own = { bytes: 0 };
	const relayed = new WeakMap();
	const defaultFetch = (u, init) => {
		calls.push({ url: u, init });
		return Promise.resolve({ body: { cancel: () => Promise.resolve() } });
	};
	return {
		via,
		own,
		relayed,
		calls,
		send(data) {
			return {
				url,
				own,
				relayed,
				via,
				data,
				tagOf,
				fetch: fetchImpl
					? (u, init) => {
							calls.push({ url: u, init });
							return fetchImpl(u, init);
						}
					: defaultFetch,
			};
		},
	};
}

test('relayBeacon returns null for ReadableStream and SharedArrayBuffer', async () => {
	const { relayBeacon } = await bundleBeaconRelay();
	const r = makeRelay();
	assert.equal(
		relayBeacon(r.send({ [Symbol.toStringTag]: 'ReadableStream' })),
		null,
	);
	assert.equal(
		relayBeacon(r.send({ [Symbol.toStringTag]: 'SharedArrayBuffer' })),
		null,
	);
	assert.equal(r.calls.length, 0);
});

test('relayBeacon chooses no-cors vs cors mode and settles bytes on resolve and reject', async () => {
	const { relayBeacon } = await bundleBeaconRelay();
	let resolveFetch;
	let cancelled = 0;
	const r = makeRelay({
		fetchImpl: () =>
			new Promise((resolve) => {
				resolveFetch = resolve;
			}),
	});

	// UTF-8 string with 4-byte emoji (surrogate pair = 4 bytes) + ASCII (1 byte) = 5 bytes
	assert.equal(relayBeacon(r.send('a😀')), true);
	assert.equal(r.own.bytes, 5);
	assert.equal(r.relayed.get(r.via), 5);
	assert.equal(r.calls[0].init.mode, 'no-cors');
	assert.equal(r.calls[0].init.keepalive, true);
	assert.equal(r.calls[0].init.credentials, 'include');

	resolveFetch({
		body: {
			cancel() {
				cancelled++;
				return Promise.resolve();
			},
		},
	});
	await new Promise((res) => setTimeout(res, 10));
	assert.equal(r.own.bytes, 0);
	assert.equal(r.relayed.get(r.via), 0);
	assert.equal(cancelled, 1);

	// Non-safelisted Blob uses mode: 'cors'; rejection still releases quota
	const r2 = makeRelay({
		fetchImpl: () => Promise.reject(new Error('net down')),
	});
	const jsonBlob = new Blob(['{}'], { type: 'application/json' });
	assert.equal(relayBeacon(r2.send(jsonBlob)), true);
	assert.equal(r2.calls[0].init.mode, 'cors');
	assert.equal(r2.own.bytes, 2);
	await new Promise((res) => setTimeout(res, 10));
	assert.equal(r2.own.bytes, 0);
	assert.equal(r2.relayed.get(r2.via), 0);
});

test('relayBeacon enforces BEACON_QUOTA for own bytes and toggles keepalive for ancestor quota', async () => {
	const { relayBeacon } = await bundleBeaconRelay();
	const r = makeRelay();
	const full = new Uint8Array(65536);

	// Exactly fills quota -> allowed with keepalive=true
	assert.equal(relayBeacon(r.send(full)), true);
	assert.equal(r.own.bytes, 65536);
	assert.equal(r.relayed.get(r.via), 65536);
	assert.equal(r.calls[0].init.keepalive, true);

	// 1 extra byte exceeds own quota -> refused
	assert.equal(relayBeacon(r.send('x')), false);
	assert.equal(r.calls.length, 1);

	// Fresh document sharing same ancestor (relayed already at 65536): sends with keepalive=false
	const rSibling = makeRelay({ via: r.via });
	rSibling.relayed.set(r.via, 65536);
	assert.equal(relayBeacon(rSibling.send(new ArrayBuffer(10))), true);
	assert.equal(rSibling.calls[0].init.keepalive, false);
	assert.equal(rSibling.own.bytes, 10);
	assert.equal(rSibling.relayed.get(r.via), 65536);

	// URLSearchParams and FormData with string + File payloads work cleanly
	const rForms = makeRelay();
	const fd = new FormData();
	fd.append('k', 'line1\nline2');
	fd.append('f', new File(['hi'], 'a.txt', { type: 'text/plain' }));
	assert.equal(relayBeacon(rForms.send(fd)), true);
	assert.equal(relayBeacon(rForms.send(new URLSearchParams('a=1'))), true);
	assert.equal(relayBeacon(rForms.send(null)), true);
	assert.equal(rForms.calls.length, 3);
	assert.equal(rForms.calls[0].init.mode, 'no-cors');
	assert.equal(rForms.calls[1].init.mode, 'no-cors');
	assert.equal(rForms.calls[2].init.body, null);
});
