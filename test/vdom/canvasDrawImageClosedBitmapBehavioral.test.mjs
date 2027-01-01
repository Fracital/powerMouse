import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualOffscreenCanvas } from './src/vdom/mdnCanvasGraphics.ts';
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

test('drawImage throws InvalidStateError when given a closed ImageBitmap', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const src = new VirtualOffscreenCanvas(8, 8);
	const srcCtx = src.getContext('2d');
	srcCtx.fillStyle = '#ff0000';
	srcCtx.fillRect(0, 0, 8, 8);
	const bitmap = src.transferToImageBitmap();

	const dst = new VirtualOffscreenCanvas(16, 16);
	const dstCtx = dst.getContext('2d');

	// Live bitmap draws normally.
	dstCtx.drawImage(bitmap, 0, 0);
	assert.equal(dst.getPixelBuffer()[0], 255);
	assert.equal(dst.getPixelBuffer()[3], 255);

	// Closed bitmap throws InvalidStateError.
	bitmap.close();
	assert.throws(
		() => dstCtx.drawImage(bitmap, 0, 0),
		(err) => {
			assert.equal(err.name, 'InvalidStateError');
			assert.equal(err.message, 'The image source is detached.');
			return true;
		},
	);

	// Zero-size live canvas still silently returns.
	const empty = new VirtualOffscreenCanvas(0, 0);
	assert.doesNotThrow(() => dstCtx.drawImage(empty, 0, 0));
});
