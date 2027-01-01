import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadObfuscate() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { obfuscateToken, deobfuscateToken } from './src/domObfuscate';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('obfuscateToken/deobfuscateToken UTF-8 round-trip with cached TextEncoder/TextDecoder', async () => {
	const { obfuscateToken, deobfuscateToken } = await loadObfuscate();
	const key = 'test-session-key-1234';
	const samples = [
		'a',
		'hello-world_123',
		'cafe\u0301-\u00e9-\u00ff-\u07ff',
		'\u4f60\u597d\u4e16\u754c-\u20ac',
		'emoji-\u{1f600}-\u{1f680}-\u{10ffff}',
		'long-'.repeat(400) + '\u{1f408}'.repeat(80),
	];
	for (const sample of samples) {
		const token = obfuscateToken(sample, key);
		assert.notEqual(token, sample);
		assert.equal(deobfuscateToken(token, key), sample);
		assert.equal(deobfuscateToken(token, 'wrong-key'), null);
	}
});
