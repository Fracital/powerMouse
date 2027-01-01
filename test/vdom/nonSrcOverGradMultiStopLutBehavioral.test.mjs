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

test('non-source-over multi-stop LUT in fillRect and fill matches _blendPixel within 2 bytes', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 48;
	const h = 36;
	for (const op of ['multiply', 'screen', 'overlay']) {
		for (const shape of ['rect', 'circle']) {
			const c = new VirtualOffscreenCanvas(w, h);
			const ctx = c.getContext('2d');
			const ref = new VirtualOffscreenCanvas(w, h);
			const rCtx = ref.getContext('2d');
			for (const x of [ctx, rCtx]) {
				x.fillStyle = '#204060';
				x.fillRect(0, 0, w, h);
				x.globalCompositeOperation = op;
				x.globalAlpha = 0.8;
			}
			const grad = ctx.createLinearGradient(4, 4, 44, 32);
			grad.addColorStop(0.05, '#e04830');
			grad.addColorStop(0.35, '#40d070');
			grad.addColorStop(0.7, '#2878f0');
			grad.addColorStop(0.95, '#f0d020');

			ctx.fillStyle = grad;
			if (shape === 'rect') {
				ctx.fillRect(0, 0, w, h);
				for (let py = 0; py < h; py++) {
					for (let px = 0; px < w; px++) {
						const col = grad.sample(px + 0.5, py + 0.5);
						rCtx._blendPixel(
							(py * w + px) * 4,
							col.r,
							col.g,
							col.b,
							col.a * 0.8,
						);
					}
				}
			} else {
				for (const x of [ctx, rCtx]) {
					x.beginPath();
					x.arc(24, 18, 14, 0, Math.PI * 2);
					x.closePath();
				}
				ctx.fill();
				rCtx._rasterizeFillSubpaths(
					rCtx._path.getSubpaths(),
					'nonzero',
					(idx, px, py) => {
						const col = grad.sample(px + 0.5, py + 0.5);
						rCtx._blendPixel(idx, col.r, col.g, col.b, col.a * 0.8);
					},
					false,
					rCtx._state.transform,
				);
			}
			const a = c.getPixelBuffer();
			const b = ref.getPixelBuffer();
			let maxDiff = 0;
			for (let i = 0; i < a.length; i++) {
				const d = Math.abs(a[i] - b[i]);
				if (d > maxDiff) maxDiff = d;
			}
			assert.ok(
				maxDiff <= 2,
				`non-srcover multi-stop ${op} ${shape} maxDiff=${maxDiff}`,
			);
		}
	}
});
