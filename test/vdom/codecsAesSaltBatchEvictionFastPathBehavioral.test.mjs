import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadCodecs() {
	const result = await esbuild.build({
		entryPoints: ['src/Codecs.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(result.outputFiles[0].text).toString('base64');
	return await import(url);
}

test('AESCodec #derived cache uses single-iterator 1/8 FIFO batch eviction', () => {
	const src = fs.readFileSync('src/Codecs.ts', 'utf8');
	assert.equal(src.includes('this.#derived.keys().next().value'), false);
	assert.match(
		src,
		/if \(this\.#derived\.size >= 256\)\s*\{\s*let drop = 32;\s*for \(const oldest of this\.#derived\.keys\(\)\)\s*\{\s*this\.#derived\.delete\(oldest\);\s*if \(--drop === 0\) break;\s*\}\s*\}/,
	);
});

test('AESCodec round-trips past the 256-salt eviction boundary', async () => {
	const { AESCodec } = await loadCodecs();
	const codec = new AESCodec('test-key-w1013');
	const samples = [];
	for (let i = 0; i < 300; i++) {
		const plain = `https://example.com/item/${i}?q=hello`;
		const enc = codec.encodeStable(plain);
		assert.equal(codec.decode(enc), plain);
		if (i < 5 || i >= 295) samples.push([plain, enc]);
	}
	for (const [plain, enc] of samples) {
		assert.equal(codec.decode(enc), plain);
	}
});
