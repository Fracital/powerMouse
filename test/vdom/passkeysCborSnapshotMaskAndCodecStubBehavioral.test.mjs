import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-cbor-snap-stub-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outCbor = join(outDir, 'cbor.mjs');
	const outSnap = join(outDir, 'snapshotMask.mjs');
	const outStub = join(outDir, 'codecInstanceStub.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/passkeys/cbor.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outCbor,
		}),
		esbuild.build({
			entryPoints: ['src/blocker/snapshotMask.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outSnap,
		}),
		esbuild.build({
			entryPoints: ['src/wasm/codecInstanceStub.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outStub,
		}),
	]);
	const [cbor, snap, stub] = await Promise.all([
		import(pathToFileURL(outCbor).href),
		import(pathToFileURL(outSnap).href),
		import(pathToFileURL(outStub).href),
	]);
	return {
		cbor,
		snap,
		stub,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('passkeys cbor, blocker snapshotMask, and wasm codecInstanceStub behavioral', async () => {
	const { cbor, snap, stub, cleanup } = await loadModules();
	try {
		// passkeys/cbor.ts
		assert.deepEqual(Array.from(cbor.encodeCBOR(true)), [0xf5]);
		assert.deepEqual(Array.from(cbor.encodeCBOR(false)), [0xf4]);
		assert.deepEqual(Array.from(cbor.encodeCBOR(0)), [0x00]);
		assert.deepEqual(Array.from(cbor.encodeCBOR(23)), [0x17]);
		assert.deepEqual(Array.from(cbor.encodeCBOR(24)), [0x18, 0x18]);
		assert.deepEqual(Array.from(cbor.encodeCBOR(-1)), [0x20]);
		assert.deepEqual(Array.from(cbor.encodeCBOR(-25)), [0x38, 0x18]);
		assert.throws(() => cbor.encodeCBOR(1.5), RangeError);
		assert.deepEqual(Array.from(cbor.encodeCBOR('hi')), [0x62, 0x68, 0x69]);
		assert.deepEqual(
			Array.from(cbor.encodeCBOR(new Uint8Array([1, 2]))),
			[0x42, 0x01, 0x02],
		);
		assert.deepEqual(Array.from(cbor.encodeCBOR([1, 2])), [0x82, 0x01, 0x02]);
		// Map keys sorted by encoded length then bytewise: 1 before 2 before "a" before "aa"
		const map = new Map([
			['aa', 1],
			[2, 2],
			['a', 3],
			[1, 4],
		]);
		const encodedMap = Array.from(cbor.encodeCBOR(map));
		assert.equal(encodedMap[0], 0xa4);
		assert.deepEqual(encodedMap.slice(1, 5), [0x01, 0x04, 0x02, 0x02]);
		assert.deepEqual(
			Array.from(cbor.concat([new Uint8Array([1, 2]), new Uint8Array([3])])),
			[1, 2, 3],
		);

		// blocker/snapshotMask.ts
		const raw = new Uint8Array(25);
		for (let i = 0; i < raw.length; i++) raw[i] = i;
		const maskedSync = snap.maskAdblockSnapshotSync(raw);
		assert.equal(
			new TextDecoder().decode(maskedSync.subarray(0, 8)),
			snap.SNAPSHOT_MASK_PREFIX,
		);
		assert.deepEqual(
			Array.from(await snap.unmaskAdblockSnapshot(maskedSync)),
			Array.from(raw),
		);
		const gzipped = await snap.maskAdblockSnapshot(raw);
		assert.equal(gzipped[0], 0x1f);
		assert.equal(gzipped[1], 0x8b);
		assert.deepEqual(
			Array.from(await snap.unmaskAdblockSnapshot(gzipped)),
			Array.from(raw),
		);
		// Double-masking an already gzipped payload unzips first and matches
		const regzipped = await snap.maskAdblockSnapshot(gzipped);
		assert.deepEqual(
			Array.from(await snap.unmaskAdblockSnapshot(regzipped)),
			Array.from(raw),
		);

		// wasm/codecInstanceStub.ts
		assert.throws(() =>
			stub.codecInstance('', '', null, null, null, null, null),
		);
		stub.codecInstanceParts.made = () => (text) => `ok:${text}`;
		assert.equal(
			stub.codecInstance('abc', '', null, null, null, null, null),
			'ok:abc',
		);
	} finally {
		cleanup();
	}
});
