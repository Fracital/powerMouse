import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/sivCodec.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { SIVCodec } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#siv-codec-w776`
);

test('SIVCodec generates valid keys and roundtrips deterministically across URL shapes', () => {
	const key = SIVCodec.generateKey();
	assert.equal(SIVCodec.validKey(key), true);
	assert.equal(SIVCodec.validKey('short'), false);
	assert.equal(SIVCodec.validKey('A'.repeat(128)), false);
	assert.equal(SIVCodec.validKey(null), false);

	const codec = new SIVCodec(key);
	const samples = [
		'',
		'https://example.com/',
		'https://example.com/search?q=a+b&c=1#frag',
		'https://example.com/\u00e9/\u4e2d\u6587/\ud83d\ude80',
		`https://example.com/${'path/'.repeat(60)}end`,
	];

	for (const sample of samples) {
		const sealed = codec.encode(sample);
		assert.equal(codec.encode(sample), sealed);
		assert.equal(codec.decode(sealed), sample);
	}
	assert.notEqual(
		codec.encode('https://example.com/a'),
		codec.encode('https://example.com/b'),
	);
});

test('SIVCodec rejects wrong keys, tampered ciphertexts, and malformed inputs', () => {
	const keyA = SIVCodec.generateKey();
	const keyB = SIVCodec.generateKey();
	const a = new SIVCodec(keyA);
	const b = new SIVCodec(keyB);

	const sealed = a.encode('https://secret.example/token?k=1');
	assert.equal(b.decode(sealed), '');

	const last = sealed.slice(-1);
	const flipped = last === 'A' ? 'B' : 'A';
	assert.equal(a.decode(sealed.slice(0, -1) + flipped), '');

	const first = sealed[0];
	const flippedFirst = first === 'A' ? 'B' : 'A';
	assert.equal(a.decode(flippedFirst + sealed.slice(1)), '');

	assert.equal(a.decode(''), '');
	assert.equal(a.decode('not-valid-b64***'), '');
	assert.equal(a.decode('AAAA'), '');
});
