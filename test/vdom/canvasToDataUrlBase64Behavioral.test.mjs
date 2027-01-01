import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { encodeBase64 } from './src/base64.ts';
				export { VirtualOffscreenCanvas, VirtualHTMLCanvasElement } from './src/vdom/mdnCanvasGraphics.ts';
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

test('encodeBase64 matches Node base64 across 9663B, 65536B, and 262144B and toDataURL emits valid PNG data URL', async () => {
	const { encodeBase64, VirtualHTMLCanvasElement } = await loadModule();

	for (const len of [0, 1, 2, 3, 9663, 65536, 262144]) {
		const bytes = new Uint8Array(len);
		for (let i = 0; i < len; i++) bytes[i] = (i * 131 + 17) & 255;
		assert.equal(
			encodeBase64(bytes),
			Buffer.from(bytes).toString('base64'),
			`mismatch at len=${len}`,
		);
	}

	const canvas = new VirtualHTMLCanvasElement();
	canvas.width = 16;
	canvas.height = 12;
	const ctx = canvas.getContext('2d');
	ctx.fillStyle = '#e04030';
	ctx.fillRect(2, 2, 12, 8);
	const url = canvas.toDataURL('image/png');
	assert.ok(url.startsWith('data:image/png;base64,'));
	const raw = Buffer.from(url.slice('data:image/png;base64,'.length), 'base64');
	assert.deepEqual(
		[...raw.subarray(0, 8)],
		[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
	);
});
