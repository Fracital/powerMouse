import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualImageBitmap,
					VirtualHTMLCanvasElement,
					encodeRgbaToPng,
				} from './src/vdom/mdnCanvasGraphics.ts';
			`,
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

test('VirtualImageBitmap, VirtualHTMLCanvasElement, and encodeRgbaToPng behave accurately', async () => {
	const { VirtualImageBitmap, VirtualHTMLCanvasElement, encodeRgbaToPng } =
		await loadModules();

	const rgba = new Uint8ClampedArray([
		255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255,
	]);
	const bm = new VirtualImageBitmap(2, 2, rgba);
	assert.equal(bm.width, 2);
	assert.equal(bm.height, 2);
	bm.close();

	const canvas = new VirtualHTMLCanvasElement(4, 4);
	assert.equal(canvas.width, 4);
	assert.equal(canvas.height, 4);
	const png = encodeRgbaToPng(2, 2, rgba);
	assert.ok(png instanceof Uint8Array);
	assert.deepEqual(
		Array.from(png.subarray(0, 8)),
		[137, 80, 78, 71, 13, 10, 26, 10],
	);
});
