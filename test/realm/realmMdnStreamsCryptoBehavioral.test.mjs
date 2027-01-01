import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);

async function loadMdnStreamsCrypto() {
	const res = await esbuild.build({
		entryPoints: ['src/realm/mdnStreamsCrypto.ts'],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', res.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('VirtualReadableStream pipeThrough TransformStream pipeTo WritableStream preserves order and queuing strategies', async () => {
	const {
		VirtualReadableStream,
		VirtualTransformStream,
		VirtualWritableStream,
		VirtualByteLengthQueuingStrategy,
		VirtualCountQueuingStrategy,
	} = await loadMdnStreamsCrypto();

	const bls = new VirtualByteLengthQueuingStrategy({ highWaterMark: 16 });
	assert.equal(bls.size(new Uint8Array(5)), 5);
	const cs = new VirtualCountQueuingStrategy({ highWaterMark: 4 });
	assert.equal(cs.size('anything'), 1);

	const out = [];
	const readable = new VirtualReadableStream({
		start(controller) {
			controller.enqueue(1);
			controller.enqueue(2);
			controller.enqueue(3);
			controller.close();
		},
	});
	const transform = new VirtualTransformStream({
		transform(chunk, controller) {
			controller.enqueue(chunk * 10);
		},
	});
	const writable = new VirtualWritableStream({
		write(chunk) {
			out.push(chunk);
		},
	});

	await readable.pipeThrough(transform).pipeTo(writable);
	assert.deepEqual(out, [10, 20, 30]);
});

test('VirtualSubtleCrypto digest matches Node SHA-256 and HMAC sign/verify detects tampering', async () => {
	const { VirtualSubtleCrypto } = await loadMdnStreamsCrypto();
	const subtle = new VirtualSubtleCrypto();
	const payload = new TextEncoder().encode('stomp-realm-crypto-check');

	const actualHash = new Uint8Array(await subtle.digest('SHA-256', payload));
	const expectedHash = crypto.createHash('sha256').update(payload).digest();
	assert.deepEqual(actualHash, new Uint8Array(expectedHash));

	const key = await subtle.generateKey(
		{ name: 'HMAC', hash: 'SHA-256' },
		true,
		['sign', 'verify'],
	);
	const sig = new Uint8Array(await subtle.sign('HMAC', key, payload));
	assert.equal(await subtle.verify('HMAC', key, sig, payload), true);

	const tampered = payload.slice();
	tampered[0] ^= 0xff;
	assert.equal(await subtle.verify('HMAC', key, sig, tampered), false);
});

test('VirtualMessageChannel and VirtualBroadcastChannelHub isolate channels and deliver messages', async () => {
	const {
		VirtualMessageChannel,
		VirtualBroadcastChannelHub,
		createBroadcastChannelConstructor,
	} = await loadMdnStreamsCrypto();

	const ch = new VirtualMessageChannel();
	const receivedPort = [];
	ch.port2.onmessage = (ev) => receivedPort.push(ev.data);
	ch.port1.postMessage({ ok: 1 });
	await new Promise((r) => setTimeout(r, 10));
	assert.deepEqual(receivedPort, [{ ok: 1 }]);
	ch.port1.close();
	ch.port2.close();

	const hub = new VirtualBroadcastChannelHub();
	const BC = createBroadcastChannelConstructor('https://example.com', hub);
	const a1 = new BC('chan-a');
	const a2 = new BC('chan-a');
	const b1 = new BC('chan-b');
	const gotA2 = [];
	const gotB1 = [];
	a2.onmessage = (ev) => gotA2.push(ev.data);
	b1.onmessage = (ev) => gotB1.push(ev.data);
	a1.postMessage('hello-a');
	await new Promise((r) => setTimeout(r, 10));
	assert.deepEqual(gotA2, ['hello-a']);
	assert.deepEqual(gotB1, []);
	a1.close();
	a2.close();
	b1.close();
});
