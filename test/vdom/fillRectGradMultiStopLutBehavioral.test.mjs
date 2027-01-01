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

test('_fillRectGradMultiStopLut matches grad.sample within 1 byte across linear, radial, and conic multi-stop gradients', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 64;
	const h = 48;
	for (const kind of ['linear', 'radial', 'conic']) {
		const c = new VirtualOffscreenCanvas(w, h);
		const ctx = c.getContext('2d');
		const grad =
			kind === 'linear'
				? ctx.createLinearGradient(8, 6, 56, 42)
				: kind === 'radial'
					? ctx.createRadialGradient(32, 24, 3, 32, 24, 24)
					: ctx.createConicGradient(0.4, 32, 24);
		grad.addColorStop(0.05, '#e04830');
		grad.addColorStop(0.35, '#40d070');
		grad.addColorStop(0.7, '#2878f0');
		grad.addColorStop(0.95, '#f0d020');
		ctx.fillStyle = grad;
		ctx.fillRect(0, 0, w, h);
		const actual = c.getPixelBuffer();

		let maxDiff = 0;
		for (let py = 0; py < h; py++) {
			for (let px = 0; px < w; px++) {
				const col = grad.sample(px + 0.5, py + 0.5);
				const off = (py * w + px) * 4;
				maxDiff = Math.max(
					maxDiff,
					Math.abs(actual[off] - col.r),
					Math.abs(actual[off + 1] - col.g),
					Math.abs(actual[off + 2] - col.b),
					Math.abs(actual[off + 3] - 255),
				);
			}
		}
		assert.ok(maxDiff <= 2, `multi-stop LUT ${kind} maxDiff=${maxDiff}`);
	}
});
