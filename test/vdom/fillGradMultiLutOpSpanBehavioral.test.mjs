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

test('_fillGradMultiLutOpSpan matches reference across linear/radial/conic x multiply/screen/overlay x opaque/stopA', async () => {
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

	for (const kind of ['linear', 'radial', 'conic']) {
		for (const op of ['multiply', 'screen', 'overlay']) {
			for (const isAlpha of [false, true]) {
				const stops = isAlpha ? alphaStops : opaqueStops;
				const ga = isAlpha ? 0.8 : 1;
				const run = (useRef) => {
					const c = new VirtualOffscreenCanvas(w, h);
					const ctx = c.getContext('2d');
					ctx.fillStyle = isAlpha ? 'rgba(40, 130, 190, 0.75)' : '#2480c8';
					ctx.fillRect(0, 0, w, h);
					const grad =
						kind === 'linear'
							? ctx.createLinearGradient(4, 4, 44, 32)
							: kind === 'radial'
								? ctx.createRadialGradient(24, 18, 2, 24, 18, 22)
								: ctx.createConicGradient(0.4, 24, 18);
					for (const [off, col] of stops) grad.addColorStop(off, col);
					ctx.globalCompositeOperation = op;
					ctx.globalAlpha = ga;
					ctx.fillStyle = grad;
					if (!useRef) {
						ctx.beginPath();
						ctx.rect(5, 4, 38, 28);
						ctx.fill();
					} else {
						for (let py = 4; py < 32; py++) {
							for (let px = 5; px < 43; px++) {
								const s = grad.sample(px + 0.5, py + 0.5);
								ctx._blendPixel((py * w + px) * 4, s.r, s.g, s.b, s.a * ga);
							}
						}
					}
					return c.getPixelBuffer();
				};
				const diff = maxDiff(run(false), run(true));
				assert.ok(
					diff <= 3,
					`kind=${kind} op=${op} alpha=${isAlpha}: maxDiff=${diff}`,
				);
			}
		}
	}
});
