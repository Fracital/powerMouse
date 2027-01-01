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

const { SIVCodec } = await loadModule('src/sivCodec.ts');
const xor = await loadModule('src/xorWire.ts');

describe('src/sivCodec SIVCodec', () => {
	test('generates valid 128-hex keys, round-trips deterministically, and rejects tampering', () => {
		const key = SIVCodec.generateKey();
		assert.equal(SIVCodec.validKey(key), true);
		assert.equal(SIVCodec.validKey(key.toUpperCase()), false);
		assert.equal(SIVCodec.validKey('abcd'), false);

		const codec = new SIVCodec(key);
		const url = 'https://example.com/path?q=1&u=héllo';
		const sealed1 = codec.encode(url);
		const sealed2 = codec.encode(url);
		assert.equal(sealed1, sealed2);
		assert.equal(codec.decode(sealed1), url);

		// Flip a character in the seal: authentication must fail and return ''.
		const flipped = sealed1.slice(0, -1) + (sealed1.endsWith('A') ? 'B' : 'A');
		assert.equal(codec.decode(flipped), '');
		assert.equal(codec.decode('not-valid!'), '');
	});
});

describe('src/xorWire', () => {
	test('round-trips ASCII, wide Unicode, and lone surrogates and rejects malformed encodings', () => {
		const key = xor.generateKey();
		assert.equal(xor.validKey(key), true);
		const [a, b] = xor.keyHalves(key);

		for (const sample of ['', 'https://a.example/x', 'héllo😀', '\ud800x']) {
			const bytes = xor.bytesOf(sample);
			const sealed = xor.seal(bytes.slice(), a, b);
			const opened = xor.open(sealed, a, b);
			assert.ok(opened);
			assert.equal(xor.textOf(opened), sample);
		}

		// WIDE lead byte (0xff) before all-ASCII bytes is rejected as non-canonical.
		assert.equal(xor.textOf(new Uint8Array([0xff, 0x00, 0x61])), null);
		// High byte without WIDE lead is rejected.
		assert.equal(xor.textOf(new Uint8Array([0x80])), null);
		// Trailing non-zero padding bits in unbase64 are rejected.
		assert.equal(xor.unbase64('AB'), null);
		assert.equal(xor.unbase64('A'), null);
	});
});
