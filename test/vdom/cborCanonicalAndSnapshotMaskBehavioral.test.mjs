import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { encodeCBOR } = await loadModule('src/passkeys/cbor.ts');
const { maskAdblockSnapshot, unmaskAdblockSnapshot } = await loadModule(
	'src/blocker/snapshotMask.ts',
);

describe('src/passkeys/cbor encodeCBOR CTAP2 canonical bytes', () => {
	test('encodes booleans, negative ints, and canonical map key ordering', () => {
		assert.deepEqual(Array.from(encodeCBOR(true)), [0xf5]);
		assert.deepEqual(Array.from(encodeCBOR(false)), [0xf4]);
		assert.deepEqual(Array.from(encodeCBOR(-1)), [0x20]);
		assert.deepEqual(Array.from(encodeCBOR(-100)), [0x38, 0x63]);

		const map = new Map([
			['bb', 1],
			['a', 2],
			[1, 3],
			[-1, 4],
		]);
		// Encoded key order: 01 (len 1), 20 (len 1), 6161 'a' (len 2), 626262 'bb' (len 3)
		assert.deepEqual(
			Array.from(encodeCBOR(map)),
			[0xa4, 0x01, 0x03, 0x20, 0x04, 0x61, 0x61, 0x02, 0x62, 0x62, 0x62, 0x01],
		);
		assert.throws(() => encodeCBOR(1.5), RangeError);
	});
});

describe('src/blocker/snapshotMask async roundtrip', () => {
	test('round-trips mask/unmask and stays idempotent on pre-gzipped input', async () => {
		const raw = new TextEncoder().encode('adblock-engine-payload-'.repeat(30));
		const masked = await maskAdblockSnapshot(raw);
		assert.equal(masked[0], 0x1f);
		assert.equal(masked[1], 0x8b);
		const plain = await unmaskAdblockSnapshot(masked);
		assert.deepEqual(Array.from(plain), Array.from(raw));

		const remasked = await maskAdblockSnapshot(masked);
		const plainAgain = await unmaskAdblockSnapshot(remasked);
		assert.deepEqual(
			Array.from(await unmaskAdblockSnapshot(plainAgain)),
			Array.from(raw),
		);
	});
});
