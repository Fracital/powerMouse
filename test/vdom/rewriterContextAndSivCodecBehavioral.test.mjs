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

const { enter } = await loadModule('src/rewriterContext.ts');
const { SIVCodec } = await loadModule('src/sivCodec.ts');

describe('src/rewriterContext enter()', () => {
	test('memoizes identical JSON contexts and propagates/clears cache mark', () => {
		const ctx1 = JSON.stringify([
			'https://example.com/page.html',
			'base64',
			'',
			'/stomp/k1/',
			null,
			['https://example.com', 'https://proxy.example'],
			['/stomp/'],
			'mark42',
		]);
		const first = enter(ctx1);
		assert.equal(first.url.mark, 'mark42');
		assert.equal(enter(ctx1), first);

		const ctx2 = JSON.stringify([
			'https://other.example/index.html',
			'base64',
			'',
			'/stomp/k1/',
			null,
			null,
			[],
		]);
		const second = enter(ctx2);
		assert.notEqual(second, first);
		assert.equal(second.url.mark, '');
	});
});

describe('src/sivCodec SIVCodec', () => {
	test('validates 128-hex keys, round-trips deterministically, and rejects tampered/wrong-key input', () => {
		const key = SIVCodec.generateKey();
		const otherKey = SIVCodec.generateKey();
		assert.equal(SIVCodec.validKey(key), true);
		assert.equal(SIVCodec.validKey(key.toUpperCase()), false);
		assert.equal(SIVCodec.validKey('abcd'), false);

		const codec = new SIVCodec(key);
		const other = new SIVCodec(otherKey);
		const samples = [
			'',
			'https://example.com/path?a=1&b=2#frag',
			'hello 🌍 unicode',
			'x'.repeat(200),
		];
		for (const sample of samples) {
			const enc1 = codec.encode(sample);
			const enc2 = codec.encode(sample);
			assert.equal(enc1, enc2);
			assert.equal(codec.decode(enc1), sample);
			assert.equal(other.decode(enc1), '');
		}

		const sealed = codec.encode('https://secret.example/');
		const flipped = (sealed[0] === 'A' ? 'B' : 'A') + sealed.slice(1);
		assert.equal(codec.decode(flipped), '');
	});
});
