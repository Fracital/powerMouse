import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadBytecodeEngine() {
	const result = await esbuild.build({
		entryPoints: ['src/realm/BytecodeEngine.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { compileToBytecode, serializeEstg, deserializeEstg } =
	await loadBytecodeEngine();

describe('realm/BytecodeEngine ESTG serialize/deserialize roundtrip', () => {
	test('roundtrips with matching expectedSource and returns null on source mismatch or corruption', () => {
		const source = 'function sum(a, b) { return a + b; } sum(2, 3);';
		const mod = compileToBytecode(source, 'test.js');
		const bytes = serializeEstg(mod);
		assert.ok(bytes instanceof Uint8Array);

		const restored = deserializeEstg(bytes, source);
		assert.ok(restored !== null);
		assert.equal(restored.filename, 'test.js');
		assert.equal(restored.functions.length, mod.functions.length);

		// Mismatched expectedSource is rejected.
		assert.equal(deserializeEstg(bytes, source + ' '), null);

		// Corrupted payload/checksum is rejected.
		const tampered = bytes.slice();
		tampered[tampered.length - 1] ^= 0xff;
		assert.equal(deserializeEstg(tampered, source), null);

		// Truncated buffer is rejected.
		assert.equal(deserializeEstg(bytes.subarray(0, 8), source), null);
	});
});
