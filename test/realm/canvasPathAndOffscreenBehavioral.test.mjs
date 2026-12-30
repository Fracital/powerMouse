import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualTextMetrics,
					VirtualPath2D,
					VirtualOffscreenCanvas,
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

test('VirtualTextMetrics, VirtualPath2D, and VirtualOffscreenCanvas behave accurately', async () => {
	const { VirtualTextMetrics, VirtualPath2D, VirtualOffscreenCanvas } =
		await loadModules();

	const tm = new VirtualTextMetrics(40, 12);
	assert.equal(tm.width, 40);
	assert.ok(tm.actualBoundingBoxAscent > 0);

	const p = new VirtualPath2D();
	p.moveTo(0, 0);
	p.lineTo(10, 0);
	p.lineTo(10, 10);
	p.closePath();

	const oc = new VirtualOffscreenCanvas(8, 6);
	assert.equal(oc.width, 8);
	assert.equal(oc.height, 6);
	const ctx = oc.getContext('2d');
	assert.ok(ctx);
	ctx.fillStyle = '#ff0000';
	ctx.fillRect(0, 0, 4, 4);
	const px = oc.getPixelBuffer();
	assert.equal(px[0], 255);
	assert.equal(px[3], 255);
});
