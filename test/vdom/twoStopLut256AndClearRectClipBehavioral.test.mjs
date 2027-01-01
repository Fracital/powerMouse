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

test('2-stop LUT256 unlock in fillRect, _fillRectGradPatOp, and _rasterizeFillGradPatOp matches reference within maxDiff<=2', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 48;
	const h = 36;

	for (const kind of ['linear', 'radial', 'conic']) {
		for (const op of ['source-over', 'multiply', 'screen', 'overlay']) {
			for (const usePath of [false, true]) {
				const run = (useRef) => {
					const c = new VirtualOffscreenCanvas(w, h);
					const ctx = c.getContext('2d');
					ctx.fillStyle = '#285080';
					ctx.fillRect(0, 0, w, h);
					const grad =
						kind === 'linear'
							? ctx.createLinearGradient(4, 4, 44, 32)
							: kind === 'radial'
								? ctx.createRadialGradient(24, 18, 2, 24, 18, 22)
								: ctx.createConicGradient(0.4, 24, 18);
					grad.addColorStop(0, '#e04030');
					grad.addColorStop(1, '#20c090');
					ctx.globalCompositeOperation = op;
					ctx.globalAlpha = op === 'source-over' ? 0.75 : 1;
					ctx.fillStyle = grad;
					if (!useRef) {
						if (usePath) {
							ctx.beginPath();
							ctx.rect(4, 4, 40, 28);
							ctx.fill();
						} else {
							ctx.fillRect(4, 4, 40, 28);
						}
					} else {
						const ga = op === 'source-over' ? 0.75 : 1;
						for (let py = 4; py < 32; py++) {
							for (let px = 4; px < 44; px++) {
								const s = grad.sample(px + 0.5, py + 0.5);
								ctx._blendPixel((py * w + px) * 4, s.r, s.g, s.b, s.a * ga);
							}
						}
					}
					return c.getPixelBuffer();
				};
				const diff = maxDiff(run(false), run(true));
				assert.ok(
					diff <= 2,
					`2-stop kind=${kind} op=${op} path=${usePath}: maxDiff=${diff}`,
				);
			}
		}
	}
});

test('clearRect with axis-aligned clipRect matches full clipMask exactly (maxDiff=0)', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 64;
	const h = 48;

	const run = (forceMask) => {
		const c = new VirtualOffscreenCanvas(w, h);
		const ctx = c.getContext('2d');
		ctx.fillStyle = '#e05030';
		ctx.fillRect(0, 0, w, h);
		if (forceMask) {
			ctx.beginPath();
			ctx.moveTo(0, 0);
			ctx.lineTo(w, 0);
			ctx.lineTo(w, h);
			ctx.lineTo(0, h);
			ctx.lineTo(0, h / 2);
			ctx.closePath();
			ctx.clip();
		}
		ctx.beginPath();
		ctx.rect(12, 8, 30, 24);
		ctx.clip();
		if (!forceMask) assert.equal(ctx._state.clipMask, null);
		ctx.clearRect(4, 4, 50, 36);
		return c.getPixelBuffer();
	};
	assert.equal(maxDiff(run(false), run(true)), 0);
});
