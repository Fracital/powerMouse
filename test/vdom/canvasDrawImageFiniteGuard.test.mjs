import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCanvasGraphics() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/mdnCanvasGraphics.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('CanvasRenderingContext2D.drawImage ignores non-finite source/dest arguments', async () => {
	const mod = await loadCanvasGraphics();
	const src = new mod.VirtualOffscreenCanvas(8, 8);
	const sctx = src.getContext('2d');
	sctx.fillStyle = '#00ff00';
	sctx.fillRect(0, 0, 8, 8);

	const dst = new mod.VirtualOffscreenCanvas(8, 8);
	const dctx = dst.getContext('2d');
	dctx.drawImage(src, Number.NaN, 0);
	dctx.drawImage(src, 0, 0, Number.POSITIVE_INFINITY, 8);
	dctx.drawImage(src, Number.NaN, 0, 8, 8, 0, 0, 8, 8);
	const data = dctx.getImageData(0, 0, 8, 8).data;
	assert.equal(
		data.some((v) => v !== 0),
		false,
	);
});
