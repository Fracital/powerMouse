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

const STOPS = [
	[0, 'rgba(220, 40, 60, 0.25)'],
	[0.35, 'rgba(40, 200, 90, 0.85)'],
	[0.7, 'rgba(30, 110, 240, 0.45)'],
	[1, 'rgba(240, 210, 50, 0.9)'],
];

function makeGrad(ctx, kind) {
	const g =
		kind === 'linear'
			? ctx.createLinearGradient(4, 4, 44, 32)
			: kind === 'radial'
				? ctx.createRadialGradient(24, 18, 2, 24, 18, 22)
				: ctx.createConicGradient(0.4, 24, 18);
	for (const [off, col] of STOPS) g.addColorStop(off, col);
	return g;
}

test('buildGradLut256Alpha matches reference in _fillRectGradPatOp, _rasterizeFillGradPatOp, and _rasterizeStrokeSegmentGrad', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 48;
	const h = 36;

	for (const kind of ['linear', 'radial', 'conic']) {
		// 1. _fillRectGradPatOp (screen op)
		const runRectOp = (useRef) => {
			const c = new VirtualOffscreenCanvas(w, h);
			const ctx = c.getContext('2d');
			ctx.fillStyle = 'rgba(40, 70, 110, 0.8)';
			ctx.fillRect(0, 0, w, h);
			const grad = makeGrad(ctx, kind);
			ctx.globalCompositeOperation = 'screen';
			ctx.globalAlpha = 0.8;
			ctx.fillStyle = grad;
			if (!useRef) {
				ctx.fillRect(4, 4, 40, 28);
			} else {
				for (let py = 4; py < 32; py++) {
					for (let px = 4; px < 44; px++) {
						const s = grad.sample(px + 0.5, py + 0.5);
						ctx._blendPixel((py * w + px) * 4, s.r, s.g, s.b, s.a * 0.8);
					}
				}
			}
			return c.getPixelBuffer();
		};
		const d1 = maxDiff(runRectOp(false), runRectOp(true));
		assert.ok(d1 <= 3, `fillRectOp kind=${kind}: maxDiff=${d1}`);

		// 2. _rasterizeFillGradPatOp (rect path + screen op)
		const runFillOp = (useRef) => {
			const c = new VirtualOffscreenCanvas(w, h);
			const ctx = c.getContext('2d');
			ctx.fillStyle = 'rgba(50, 90, 60, 0.85)';
			ctx.fillRect(0, 0, w, h);
			const grad = makeGrad(ctx, kind);
			ctx.globalCompositeOperation = 'screen';
			ctx.globalAlpha = 0.85;
			ctx.fillStyle = grad;
			if (!useRef) {
				ctx.beginPath();
				ctx.rect(6, 5, 36, 26);
				ctx.fill();
			} else {
				for (let py = 5; py < 31; py++) {
					for (let px = 6; px < 42; px++) {
						const s = grad.sample(px + 0.5, py + 0.5);
						ctx._blendPixel((py * w + px) * 4, s.r, s.g, s.b, s.a * 0.85);
					}
				}
			}
			return c.getPixelBuffer();
		};
		const d2 = maxDiff(runFillOp(false), runFillOp(true));
		assert.ok(d2 <= 3, `fillOp kind=${kind}: maxDiff=${d2}`);

		// 3. _rasterizeStrokeSegmentGrad (source-over)
		const runStroke = (useRef) => {
			const c = new VirtualOffscreenCanvas(w, h);
			const ctx = c.getContext('2d');
			ctx.fillStyle = 'rgba(30, 50, 80, 0.9)';
			ctx.fillRect(0, 0, w, h);
			const grad = makeGrad(ctx, kind);
			ctx.globalAlpha = 0.8;
			ctx.lineWidth = 8;
			ctx.lineCap = 'butt';
			ctx.strokeStyle = grad;
			if (!useRef) {
				ctx.beginPath();
				ctx.moveTo(4, 18);
				ctx.lineTo(44, 18);
				ctx.stroke();
			} else {
				for (let py = 14; py < 22; py++) {
					for (let px = 4; px < 44; px++) {
						const s = grad.sample(px + 0.5, py + 0.5);
						ctx._blendPixel((py * w + px) * 4, s.r, s.g, s.b, s.a * 0.8);
					}
				}
			}
			return c.getPixelBuffer();
		};
		const d3 = maxDiff(runStroke(false), runStroke(true));
		assert.ok(d3 <= 3, `stroke kind=${kind}: maxDiff=${d3}`);
	}
});
