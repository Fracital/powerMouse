import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadStreamsCrypto() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/realm/mdnStreamsCrypto.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('VirtualReadableStream tee handles partial cancel, dual cancel reason tuple, and source error propagation', async () => {
	const { VirtualReadableStream } = await loadStreamsCrypto();

	let cancelReasons = null;
	const stream = new VirtualReadableStream({
		start(controller) {
			controller.enqueue('a');
			controller.enqueue('b');
			controller.close();
		},
		cancel(reasons) {
			cancelReasons = reasons;
		},
	});
	const [b1, b2] = stream.tee();
	void b1.cancel('r1');
	const out2 = [];
	const r2 = b2.getReader();
	for (;;) {
		const { value, done } = await r2.read();
		if (done) break;
		out2.push(value);
	}
	assert.deepEqual(out2, ['a', 'b']);
	assert.equal(cancelReasons, null);

	let dualReasons = null;
	const s2 = new VirtualReadableStream({
		start() {},
		cancel(reasons) {
			dualReasons = reasons;
		},
	});
	const [c1, c2] = s2.tee();
	const p1 = c1.cancel('first');
	const p2 = c2.cancel('second');
	await Promise.all([p1, p2]);
	assert.deepEqual(dualReasons, ['first', 'second']);

	const err = new Error('src fail');
	const s3 = new VirtualReadableStream({
		start(controller) {
			controller.error(err);
		},
	});
	const [e1, e2] = s3.tee();
	await assert.rejects(
		() => e1.getReader().read(),
		(e) => e === err,
	);
	await assert.rejects(
		() => e2.getReader().read(),
		(e) => e === err,
	);
});

test('VirtualReadableStream values respects preventCancel on early break', async () => {
	const { VirtualReadableStream } = await loadStreamsCrypto();

	let canceledDefault = false;
	const sDefault = new VirtualReadableStream({
		start(c) {
			c.enqueue(1);
			c.enqueue(2);
			c.close();
		},
		cancel() {
			canceledDefault = true;
		},
	});
	for await (const chunk of sDefault.values()) {
		assert.equal(chunk, 1);
		break;
	}
	assert.equal(canceledDefault, true);

	let canceledPrevent = false;
	const sPrevent = new VirtualReadableStream({
		start(c) {
			c.enqueue(10);
			c.enqueue(20);
			c.close();
		},
		cancel() {
			canceledPrevent = true;
		},
	});
	for await (const chunk of sPrevent.values({ preventCancel: true })) {
		assert.equal(chunk, 10);
		break;
	}
	assert.equal(canceledPrevent, false);
	const rest = [];
	for await (const chunk of sPrevent) {
		rest.push(chunk);
	}
	assert.deepEqual(rest, [20]);
});

test('VirtualSubtleCrypto honors subarray slices, clones JWK, and exposes Symbol.toStringTag', async () => {
	const { VirtualSubtleCrypto } = await loadStreamsCrypto();

	const subtle = new VirtualSubtleCrypto();
	assert.equal(subtle[Symbol.toStringTag], 'SubtleCrypto');
	assert.equal(Object.prototype.toString.call(subtle), '[object SubtleCrypto]');

	const backing = new Uint8Array([0xaa, 0xbb, 1, 2, 3, 0xcc]);
	const slice = backing.subarray(2, 5);
	const digestSlice = new Uint8Array(await subtle.digest('SHA-256', slice));
	const digestExact = new Uint8Array(
		await subtle.digest('SHA-256', new Uint8Array([1, 2, 3])),
	);
	assert.deepEqual(digestSlice, digestExact);

	const key = await subtle.generateKey(
		{ name: 'HMAC', hash: 'SHA-256' },
		true,
		['sign', 'verify'],
	);
	const jwk = await subtle.exportKey('jwk', key);
	assert.equal(jwk.kty, 'oct');
	const imported = await subtle.importKey(
		'jwk',
		jwk,
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign', 'verify'],
	);

	const sig = await subtle.sign('HMAC', imported, slice);
	assert.equal(
		await subtle.verify('HMAC', imported, sig, new Uint8Array([1, 2, 3])),
		true,
	);
	assert.equal(
		await subtle.verify('HMAC', imported, sig, new Uint8Array([1, 2, 4])),
		false,
	);
});
