import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualBlob } from './src/realm/mdnWebPlatform.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('VirtualBlob encodes single UTF-8/emoji string and multi-part buffers with exact parity', async () => {
	const { VirtualBlob } = await loadWebPlatform();
	const sample = 'hello \u00e9 \u2603 \ud83d\ude80 '.repeat(256);

	const single = new VirtualBlob([sample], { type: 'text/plain' });
	const expected = Buffer.from(sample, 'utf8');
	assert.equal(single.size, expected.byteLength);
	assert.deepEqual(await single.bytes(), new Uint8Array(expected));

	// Lone surrogate is replaced with U+FFFD by host TextEncoder.
	const surrogate = new VirtualBlob(['a\ud800b']);
	assert.deepEqual(
		await surrogate.bytes(),
		new Uint8Array(new TextEncoder().encode('a\ud800b')),
	);

	// Multi-part concatenation still matches Buffer.concat.
	const multi = new VirtualBlob(['one-', new Uint8Array([65, 66]), '-end']);
	assert.equal(await multi.text(), 'one-AB-end');

	// Empty blob returns 0 bytes.
	const empty = new VirtualBlob([]);
	assert.equal(empty.size, 0);
	assert.equal((await empty.bytes()).byteLength, 0);
});
