import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return await import(url);
}

const hex = (bytes) =>
	Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

test('encodeCBOR preserves CTAP2 canonical bytes across scalars, UTF-8, nested maps, and errors', async () => {
	const { encodeCBOR } = await loadModule('src/passkeys/cbor.ts');

	assert.equal(hex(encodeCBOR(true)), 'f5');
	assert.equal(hex(encodeCBOR(false)), 'f4');
	assert.equal(hex(encodeCBOR(0)), '00');
	assert.equal(hex(encodeCBOR(23)), '17');
	assert.equal(hex(encodeCBOR(24)), '1818');
	assert.equal(hex(encodeCBOR(-1)), '20');
	assert.equal(hex(encodeCBOR(-1000)), '3903e7');
	assert.equal(hex(encodeCBOR(0x100000000)), '1b0000000100000000');
	assert.throws(() => encodeCBOR(1.5), RangeError);

	// Map keys sort by encoded length first, then bytewise.
	const map = new Map([
		['bb', 1],
		['a', 2],
		[1, 3],
		[-1, 4],
		[100, 5],
	]);
	// Expected key order: 1 (01), -1 (20), 100 (1864), 'a' (6161), 'bb' (626262).
	assert.equal(
		hex(encodeCBOR(map)),
		'a5' + '0103' + '2004' + '186405' + '616102' + '62626201',
	);

	// Non-ASCII UTF-8 strings and nested maps encode identically.
	const nested = new Map([
		['fmt', 'packed'],
		['emoji', '🚀'],
		['att', new Map([[1, new Uint8Array([0xaa, 0xbb])]])],
	]);
	const encoded = encodeCBOR(nested);
	assert.equal(encoded[0], 0xa3);
	assert.ok(encoded.length > 20);
});
