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

function maxDiff(a, b) {
	let d = 0;
	for (let i = 0; i < a.length; i++) {
		const diff = Math.abs(a[i] - b[i]);
		if (diff > d) d = diff;
	}
	return d;
}

test('radial multiLut screen and overlay helpers match reference across opaque, stopA, ga07, and clip', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 48;
	const h = 36;
	const opaqueStops = [
		[0, '#e04030'],
		[0.35, '#28c85a'],
		[0.7, '#1e6ef0'],
		[1, '#f0d232'],
	];
	const alphaStops = [
		[0, 'rgba(224, 64, 48, 0.25)'],
		[0.35, 'rgba(40, 200, 90, 0.85)'],
		[0.7, 'rgba(30, 110, 240, 0.45)'],
		[1, 'rgba(240, 210, 50, 0.9)'],
	];

	const cases = [
		{
			name: 'rg4_scr_opaque',
			op: 'screen',
			stops: opaqueStops,
			ga: 1,
			clip: false,
			bg: '#24486c',
		},
		{
			name: 'rg4_scr_ga07',
			op: 'screen',
			stops: opaqueStops,
			ga: 0.7,
			clip: true,
			bg: 'rgba(40, 72, 108, 0.8)',
		},
		{
			name: 'rg4_ovl_opaque',
			op: 'overlay',
			stops: opaqueStops,
			ga: 1,
			clip: false,
			bg: '#2490d8',
		},
		{
			name: 'rg4_ovl_stopA',
			op: 'overlay',
			stops: alphaStops,
			ga: 1,
			clip: true,
			bg: 'rgba(40, 150, 210, 0.75)',
		},
	];

	for (const tc of cases) {
		const run = (useRef) => {
			const c = new VirtualOffscreenCanvas(w, h);
			const ctx = c.getContext('2d');
			ctx.fillStyle = tc.bg;
			ctx.fillRect(0, 0, w, h);
			if (tc.clip) {
				ctx.beginPath();
				ctx.rect(5, 4, 38, 28);
				ctx.clip();
			}
			const grad = ctx.createRadialGradient(24, 18, 2, 24, 18, 22);
			for (const [off, col] of tc.stops) grad.addColorStop(off, col);
			ctx.globalCompositeOperation = tc.op;
			ctx.globalAlpha = tc.ga;
			ctx.fillStyle = grad;
			if (!useRef) {
				ctx.fillRect(2, 2, 44, 32);
			} else {
				const clipMask = ctx._ensureClipMask();
				for (let py = 2; py < 34; py++) {
					for (let px = 2; px < 46; px++) {
						const pIdx = py * w + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const s = grad.sample(px + 0.5, py + 0.5);
						ctx._blendPixel(pIdx * 4, s.r, s.g, s.b, s.a * tc.ga);
					}
				}
			}
			return c.getPixelBuffer();
		};
		const diff = maxDiff(run(false), run(true));
		assert.ok(diff <= 3, `${tc.name}: maxDiff=${diff} > 3`);
	}
});
