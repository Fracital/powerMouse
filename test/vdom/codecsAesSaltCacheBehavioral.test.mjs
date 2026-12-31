import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { AESCodec } from './src/Codecs.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('AESCodec round-trips encode, encodeStable, and repeated decode with exact salt parity', async () => {
	const { AESCodec } = await loadModule();
	const c1 = new AESCodec('secret-key-1');
	const c2 = new AESCodec('secret-key-1');

	for (const sample of [
		'',
		'https://example.com/a/b?x=1&y=2#frag',
		'https://example.com/caf\u00e9/\u2603',
	]) {
		const enc = c1.encode(sample);
		assert.equal(c1.decode(enc), sample);
		assert.equal(c2.decode(enc), sample);

		const s1 = c1.encodeStable(sample);
		const s2 = c2.encodeStable(sample);
		assert.equal(s1, s2);
		assert.equal(c1.decode(s1), sample);
		// Repeated decode hits the per-salt derived key cache.
		assert.equal(c1.decode(s1), sample);
	}
});
