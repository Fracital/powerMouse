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

function makePatternSource(VirtualOffscreenCanvas, w, h) {
	const src = new VirtualOffscreenCanvas(w, h);
	const sctx = src.getContext('2d');
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			sctx.fillStyle = `rgb(${(x * 17) & 255}, ${(y * 23) & 255}, ${((x + y) * 13) & 255})`;
			sctx.fillRect(x, y, 1, 1);
		}
	}
	return src;
}

function makeClipCanvas(VirtualOffscreenCanvas, w, h, mode) {
	const c = new VirtualOffscreenCanvas(w, h);
	const ctx = c.getContext('2d');
	ctx.fillStyle = '#204060';
	ctx.fillRect(0, 0, w, h);
	ctx.beginPath();
	ctx.rect(10, 12, 26, 22);
	ctx.clip();
	if (mode === 'mask') ctx._ensureClipMask();
	return { c, ctx };
}

test('drawImage 1:1, scaled, and rotated under clipRect skip _ensureClipMask and match masked clip', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const src = makePatternSource(VirtualOffscreenCanvas, 32, 32);
	const ops = ['source-over', 'copy', 'multiply', 'screen', 'overlay'];
	for (const op of ops) {
		for (const kind of ['1to1', 'scaled', 'rotated']) {
			const fast = makeClipCanvas(VirtualOffscreenCanvas, 64, 64, 'rect');
			const ref = makeClipCanvas(VirtualOffscreenCanvas, 64, 64, 'mask');
			for (const ctx of [fast.ctx, ref.ctx]) {
				ctx.globalCompositeOperation = op;
				if (kind === '1to1') {
					ctx.drawImage(src, 4, 6);
				} else if (kind === 'scaled') {
					ctx.drawImage(src, 0, 0, 32, 32, 4, 6, 48, 40);
				} else {
					ctx.save();
					ctx.translate(24, 24);
					ctx.rotate(0.45);
					ctx.drawImage(src, -16, -16);
					ctx.restore();
				}
			}
			assert.equal(
				fast.ctx._state.clipMask,
				null,
				`${op} ${kind} must not materialize clipMask`,
			);
			const fb = fast.c.getPixelBuffer();
			const rb = ref.c.getPixelBuffer();
			assert.deepEqual(fb, rb, `${op} ${kind} must match masked clip`);
		}
	}
});
