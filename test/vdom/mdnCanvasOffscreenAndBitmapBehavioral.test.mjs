import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualImageBitmap,
					VirtualOffscreenCanvas,
				} from './src/vdom/mdnCanvasGraphics.ts';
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

test('VirtualImageBitmap copies input pixels and clears dimensions on close', async () => {
	const { VirtualImageBitmap } = await loadModule();
	const src = new Uint8ClampedArray([10, 20, 30, 255]);
	const bmp = new VirtualImageBitmap(1, 1, src);
	src[0] = 99;
	assert.equal(bmp.width, 1);
	assert.equal(bmp.height, 1);
	assert.equal(bmp.getPixelBuffer()[0], 10);

	bmp.close();
	assert.equal(bmp.width, 0);
	assert.equal(bmp.height, 0);
	assert.equal(bmp.getPixelBuffer().length, 0);
});

test('VirtualOffscreenCanvas handles resize, context lookup, PNG export, and bitmap transfer', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const zero = new VirtualOffscreenCanvas(-5, NaN);
	assert.equal(zero.width, 0);
	assert.equal(zero.height, 0);
	assert.equal(zero.toDataURL(), 'data:,');

	const canvas = new VirtualOffscreenCanvas(2, 2);
	assert.equal(canvas.getContext('webgl'), null);
	const ctx = canvas.getContext('2d');
	assert.equal(canvas.getContext('2d'), ctx);

	canvas.getPixelBuffer()[0] = 255;
	canvas.getPixelBuffer()[3] = 255;
	assert.ok(canvas.toDataURL().startsWith('data:image/png;base64,'));

	const blob = await canvas.convertToBlob({ type: 'image/png' });
	assert.equal(blob.type, 'image/png');
	assert.ok(blob.size > 8);

	const bmp = canvas.transferToImageBitmap();
	assert.equal(bmp.getPixelBuffer()[0], 255);
	assert.equal(canvas.getPixelBuffer()[0], 0);

	canvas.width = 4;
	assert.equal(canvas.width, 4);
	assert.equal(canvas.getPixelBuffer().length, 4 * 2 * 4);
});
