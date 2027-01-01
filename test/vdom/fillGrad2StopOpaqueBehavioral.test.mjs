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

test('_fillGrad2StopOpaqueSpan matches grad.sample across linear, radial, and conic circle fills', async () => {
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
						? ctx.createRadialGradient(32, 24, 2, 32, 24, 20)
						: ctx.createConicGradient(0.4, 32, 24);
			grad.addColorStop(0.1, '#e04830');
			grad.addColorStop(0.9, '#2878f0');
			ctx.fillStyle = grad;
			ctx.beginPath();
			ctx.arc(32, 24, 18, 0, Math.PI * 2);
			ctx.closePath();
			if (!useRef) {
				ctx.fill();
			} else {
				const buf = c.getPixelBuffer();
				ctx._rasterizeFillSubpaths(
					ctx._path.getSubpaths(),
					'nonzero',
					(idx, px, py) => {
						const col = grad.sample(px + 0.5, py + 0.5);
						buf[idx] = col.r;
						buf[idx + 1] = col.g;
						buf[idx + 2] = col.b;
						buf[idx + 3] = 255;
					},
					false,
					ctx._state.transform,
				);
			}
			return c.getPixelBuffer();
		};
		assert.deepEqual(
			run(false),
			run(true),
			`fill 2-stop opaque srcOver ${kind}`,
		);
	}
});
