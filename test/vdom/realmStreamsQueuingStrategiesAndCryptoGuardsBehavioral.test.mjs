import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadStreamsCrypto() {
	const entry = path.resolve('src/realm/mdnStreamsCrypto.ts');
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('Queuing strategies validate init, coerce highWaterMark, and compute sizes', async () => {
	const {
		VirtualByteLengthQueuingStrategy,
		VirtualCountQueuingStrategy,
		VirtualReadableStream,
		VirtualWritableStream,
	} = await loadStreamsCrypto();

	assert.throws(() => new VirtualByteLengthQueuingStrategy({}), TypeError);
	assert.throws(() => new VirtualCountQueuingStrategy(null), TypeError);

	const bls = new VirtualByteLengthQueuingStrategy({ highWaterMark: '16' });
	assert.equal(bls.highWaterMark, 16);
	assert.equal(bls.size(new Uint8Array(7)), 7);
	assert.equal(bls.size(new ArrayBuffer(12)), 12);
	assert.equal(bls.size({ byteLength: 3 }), 3);
	assert.equal(bls.size({}), undefined);

	const cs = new VirtualCountQueuingStrategy({ highWaterMark: '4' });
	assert.equal(cs.highWaterMark, 4);
	assert.equal(cs.size('anything'), 1);
	assert.equal(cs.size(undefined), 1);

	assert.throws(
		() => new VirtualReadableStream({}, { highWaterMark: -1 }),
		RangeError,
	);
	assert.throws(
		() => new VirtualWritableStream({}, { highWaterMark: Number.NaN }),
		RangeError,
	);
});

test('VirtualCrypto.getRandomValues enforces view types, 65536 quota, and subarray bounds', async () => {
	const { VirtualCrypto } = await loadStreamsCrypto();
	const vc = new VirtualCrypto();

	assert.throws(() => vc.getRandomValues(new ArrayBuffer(4)), TypeError);
	for (const bad of [
		new DataView(new ArrayBuffer(4)),
		new Float32Array(2),
		new Float64Array(1),
	]) {
		assert.throws(
			() => vc.getRandomValues(bad),
			(err) => err.name === 'TypeMismatchError',
		);
	}
	assert.throws(
		() => vc.getRandomValues(new Uint8Array(65537)),
		(err) => err.name === 'QuotaExceededError',
	);

	// Exact 65536-byte limit succeeds
	const maxBuf = new Uint8Array(65536);
	assert.equal(vc.getRandomValues(maxBuf), maxBuf);

	// Subarray fill leaves surrounding guard bytes untouched
	const backing = new Uint8Array(16).fill(0xaa);
	const view = backing.subarray(4, 12);
	assert.equal(vc.getRandomValues(view), view);
	assert.equal(backing[3], 0xaa);
	assert.equal(backing[12], 0xaa);

	// randomUUID produces distinct v4 UUIDs
	const u1 = vc.randomUUID();
	const u2 = vc.randomUUID();
	assert.match(
		u1,
		/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
	);
	assert.notEqual(u1, u2);
});
