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

test('_fillRectGradMultiLutBlendOp matches sample + _blendPixel across linear/radial/conic x darken/lighten/difference/exclusion', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 48;
	const h = 40;
	const ops = ['darken', 'lighten', 'difference', 'exclusion'];
	const kinds = ['linear', 'radial', 'conic'];
	for (const kind of kinds) {
		for (const op of ops) {
			for (const mode of ['opaque', 'stopA', 'ga07', 'clipped']) {
				const fast = new VirtualOffscreenCanvas(w, h);
				const ref = new VirtualOffscreenCanvas(w, h);
				const fc = fast.getContext('2d');
				const rc = ref.getContext('2d');
				for (const ctx of [fc, rc]) {
					ctx.fillStyle = 'rgba(64, 128, 192, 1)';
					ctx.fillRect(0, 0, w, h);
					if (mode === 'clipped') {
						ctx.beginPath();
						ctx.rect(6, 5, 30, 26);
						ctx.clip();
						ctx._ensureClipMask();
					}
					ctx.globalCompositeOperation = op;
					ctx.globalAlpha = mode === 'ga07' ? 0.7 : 1;
				}
				const makeGrad = (ctx) => {
					const g =
						kind === 'linear'
							? ctx.createLinearGradient(0, 0, w, h)
							: kind === 'radial'
								? ctx.createRadialGradient(24, 20, 4, 24, 20, 24)
								: ctx.createConicGradient(0.4, 24, 20);
					g.addColorStop(0, 'rgba(220, 40, 80, 1)');
					g.addColorStop(
						0.5,
						mode === 'stopA'
							? 'rgba(40, 200, 120, 0.5)'
							: 'rgba(40, 200, 120, 1)',
					);
					g.addColorStop(1, 'rgba(30, 90, 240, 1)');
					return g;
				};
				fc.fillStyle = makeGrad(fc);
				fc.fillRect(0, 0, w, h);

				const rg = makeGrad(rc);
				const cm = rc._ensureClipMask();
				for (let py = 0; py < h; py++) {
					for (let px = 0; px < w; px++) {
						const pIdx = py * w + px;
						if (cm && cm[pIdx] === 0) continue;
						const c = rg.sample(px + 0.5, py + 0.5);
						rc._blendPixel(
							pIdx * 4,
							c.r,
							c.g,
							c.b,
							c.a * rc._state.globalAlpha,
						);
					}
				}
				const fb = fast.getPixelBuffer();
				const rb = ref.getPixelBuffer();
				let maxDiff = 0;
				for (let i = 0; i < fb.length; i++) {
					const d = Math.abs(fb[i] - rb[i]);
					if (d > maxDiff) maxDiff = d;
				}
				assert.ok(
					maxDiff <= 3,
					`${kind} ${op} ${mode} maxDiff=${maxDiff} exceeded 3`,
				);
			}
		}
	}
});
