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

test('_fillRectGradMultiStopLut matches grad.sample within 2 bytes across linear, radial, and conic multi-stop circle fills', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 64;
	const h = 48;
	for (const kind of ['linear', 'radial', 'conic']) {
		const c = new VirtualOffscreenCanvas(w, h);
		const ctx = c.getContext('2d');
		const ref = new VirtualOffscreenCanvas(w, h);
		const rCtx = ref.getContext('2d');
		const grad =
			kind === 'linear'
				? ctx.createLinearGradient(8, 6, 56, 42)
				: kind === 'radial'
					? ctx.createRadialGradient(32, 24, 2, 32, 24, 22)
					: ctx.createConicGradient(0.4, 32, 24);
		grad.addColorStop(0.05, '#e04830');
		grad.addColorStop(0.35, '#40d070');
		grad.addColorStop(0.7, '#2878f0');
		grad.addColorStop(0.95, '#f0d020');

		ctx.fillStyle = grad;
		ctx.beginPath();
		ctx.arc(32, 24, 18, 0, Math.PI * 2);
		ctx.closePath();
		ctx.fill();

		rCtx.beginPath();
		rCtx.arc(32, 24, 18, 0, Math.PI * 2);
		rCtx.closePath();
		const rBuf = ref.getPixelBuffer();
		rCtx._rasterizeFillSubpaths(
			rCtx._path.getSubpaths(),
			'nonzero',
			(idx, px, py) => {
				const col = grad.sample(px + 0.5, py + 0.5);
				rBuf[idx] = col.r;
				rBuf[idx + 1] = col.g;
				rBuf[idx + 2] = col.b;
				rBuf[idx + 3] = 255;
			},
			false,
			rCtx._state.transform,
		);

		const actual = c.getPixelBuffer();
		let maxDiff = 0;
		for (let i = 0; i < actual.length; i++) {
			const d = Math.abs(actual[i] - rBuf[i]);
			if (d > maxDiff) maxDiff = d;
		}
		assert.ok(maxDiff <= 2, `fill multi-stop LUT ${kind} maxDiff=${maxDiff}`);
	}
});
