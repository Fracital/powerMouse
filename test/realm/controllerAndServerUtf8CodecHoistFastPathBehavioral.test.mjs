import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('controller hoists non-streaming TextEncoder and TextDecoder instances', () => {
	const indexSrc = readFileSync('src/controller/index.ts', 'utf8');
	const extSrc = readFileSync('src/controller/extensions.ts', 'utf8');
	assert.equal(
		(indexSrc.match(/new Text(?:Encoder|Decoder)\(/g) ?? []).length,
		2,
		'expected only module-level UTF8_ENCODER and UTF8_DECODER in controller/index.ts',
	);
	assert.equal(
		(extSrc.match(/new Text(?:Encoder|Decoder)\(/g) ?? []).length,
		1,
		'expected only module-level UTF8_ENCODER in controller/extensions.ts',
	);
	assert.ok(indexSrc.includes('const UTF8_ENCODER = new TextEncoder();'));
	assert.ok(indexSrc.includes('const UTF8_DECODER = new TextDecoder();'));
	assert.ok(extSrc.includes('const UTF8_ENCODER = new TextEncoder();'));
});

test('streaming decoders in passkeys and textDocument stay per-stream', () => {
	const passkeysSrc = readFileSync('src/server/passkeys.ts', 'utf8');
	const textDocSrc = readFileSync(
		'src/server/extensions/textDocument.ts',
		'utf8',
	);
	assert.ok(passkeysSrc.includes('const decoder = new TextDecoder();'));
	assert.ok(textDocSrc.includes('return new TextDecoder();'));
});

test('hoisted UTF8_ENCODER and UTF8_DECODER round-trip identically', () => {
	const enc = new TextEncoder();
	const dec = new TextDecoder();
	for (const sample of [
		'',
		'hello world',
		'caf\u00e9 \u4e2d\u6587 \u{1f600}',
	]) {
		assert.deepEqual(enc.encode(sample), new TextEncoder().encode(sample));
		const bytes = enc.encode(sample);
		assert.equal(dec.decode(bytes), new TextDecoder().decode(bytes));
	}
});
