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

test('_fillRectGrad2StopSrcOverOpaque matches grad.sample across linear, radial, and conic gradients', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 64;
	const h = 48;
	for (const kind of ['linear', 'radial', 'conic']) {
		const run = (useRef) => {
			const c = new VirtualOffscreenCanvas(w, h);
			const ctx = c.getContext('2d');
			const grad =
				kind === 'linear'
					? ctx.createLinearGradient(8, 6, 56, 42)
					: kind === 'radial'
						? ctx.createRadialGradient(32, 24, 3, 32, 24, 24)
						: ctx.createConicGradient(0.4, 32, 24);
			grad.addColorStop(0.1, '#e04830');
			grad.addColorStop(0.9, '#2878f0');
			ctx.fillStyle = grad;
			if (!useRef) {
				ctx.fillRect(0, 0, w, h);
			} else {
				const buf = c.getPixelBuffer();
				for (let py = 0; py < h; py++) {
					for (let px = 0; px < w; px++) {
						const col = grad.sample(px + 0.5, py + 0.5);
						const off = (py * w + px) * 4;
						buf[off] = col.r;
						buf[off + 1] = col.g;
						buf[off + 2] = col.b;
						buf[off + 3] = 255;
					}
				}
			}
			return c.getPixelBuffer();
		};
		assert.deepEqual(run(false), run(true), `2-stop srcOver opaque ${kind}`);
	}
});
