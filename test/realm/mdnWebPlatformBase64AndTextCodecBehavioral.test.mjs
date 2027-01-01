import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	entryPoints: ['src/realm/mdnWebPlatform.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { virtualBtoa, virtualAtob, VirtualTextEncoder } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

test('virtualBtoa/virtualAtob match native btoa/atob including error cases and large inputs', () => {
	const samples = ['', 'a', 'ab', 'abc', 'abcd', '\x00\x7f\x80\xff'];
	for (const s of samples) {
		assert.equal(virtualBtoa(s), btoa(s));
		assert.equal(virtualAtob(btoa(s)), s);
	}
	assert.equal(virtualAtob('  YQ==\n '), atob('  YQ==\n '));
	assert.equal(virtualAtob('YQ'), atob('YQ'));
	assert.equal(virtualAtob('YWI'), atob('YWI'));

	// Large > 4096B round-trip
	const big = 'A'.repeat(16384);
	assert.equal(virtualBtoa(big), btoa(big));
	assert.equal(virtualAtob(btoa(big)), big);

	// Invalid inputs throw InvalidCharacterError
	assert.throws(
		() => virtualBtoa('\u0100'),
		(e) => e.name === 'InvalidCharacterError',
	);
	for (const bad of ['a', 'ab=c', 'ab$c', 'ab===']) {
		assert.throws(
			() => virtualAtob(bad),
			(e) => e.name === 'InvalidCharacterError',
			`expected throw for ${bad}`,
		);
	}
});

test('VirtualTextEncoder.encodeInto matches native TextEncoder.encodeInto', () => {
	const vEnc = new VirtualTextEncoder();
	const nEnc = new TextEncoder();

	for (const input of ['hello', 'caf\u00e9', 'a\uD83D\uDE00b', 'x\uD800y']) {
		const d1 = new Uint8Array(4);
		const d2 = new Uint8Array(4);
		assert.deepEqual(vEnc.encodeInto(input, d1), nEnc.encodeInto(input, d2));
		assert.deepEqual(d1, d2);
	}
});
