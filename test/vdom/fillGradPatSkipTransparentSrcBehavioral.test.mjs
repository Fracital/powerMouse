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

function makeCheckerboardPattern(VirtualOffscreenCanvas) {
	const pat = new VirtualOffscreenCanvas(8, 8);
	const pCtx = pat.getContext('2d');
	for (let y = 0; y < 8; y++) {
		for (let x = 0; x < 8; x++) {
			if (((x + y) & 1) === 0) {
				pCtx.fillStyle =
					(x & 2) === 0 ? 'rgba(220, 60, 40, 0.75)' : 'rgb(40, 180, 220)';
				pCtx.fillRect(x, y, 1, 1);
			}
		}
	}
	return pat;
}

function diffPixels(a, b) {
	let maxDiff = 0;
	for (let i = 0; i < a.length; i++) {
		const d = Math.abs(a[i] - b[i]);
		if (d > maxDiff) maxDiff = d;
	}
	return maxDiff;
}

const SKIPPED_OPS = ['screen', 'overlay', 'difference', 'saturation'];
const GUARDED_OPS = [
	'copy',
	'source-in',
	'source-out',
	'destination-in',
	'destination-atop',
];

test('skipTransparentSrc preserves exact output for fillRect, fill, and stroke pattern ops', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const patSrc = makeCheckerboardPattern(VirtualOffscreenCanvas);
	const sBuf = patSrc.getPixelBuffer();
	const w = 32;
	const h = 32;

	for (const op of [...SKIPPED_OPS, ...GUARDED_OPS]) {
		const runFillRect = (useRef) => {
			const c = new VirtualOffscreenCanvas(w, h);
			const ctx = c.getContext('2d');
			ctx.fillStyle = 'rgba(40, 90, 160, 0.8)';
			ctx.fillRect(0, 0, w, h);
			ctx.globalCompositeOperation = op;
			ctx.globalAlpha = 0.85;
			ctx.fillStyle = ctx.createPattern(patSrc, 'repeat');
			if (!useRef) {
				ctx.fillRect(2, 3, 26, 25);
			} else {
				for (let py = 3; py < 28; py++) {
					const sy = py % 8;
					for (let px = 2; px < 28; px++) {
						const sx = px % 8;
						const idx = (sy * 8 + sx) * 4;
						ctx._blendPixel(
							(py * w + px) * 4,
							sBuf[idx],
							sBuf[idx + 1],
							sBuf[idx + 2],
							(sBuf[idx + 3] / 255) * 0.85,
						);
					}
				}
			}
			return c.getPixelBuffer();
		};
		assert.equal(
			diffPixels(runFillRect(false), runFillRect(true)),
			0,
			`fillRect mismatch for op=${op}`,
		);

		const runFillPath = (useRef) => {
			const c = new VirtualOffscreenCanvas(w, h);
			const ctx = c.getContext('2d');
			ctx.fillStyle = 'rgba(180, 70, 50, 0.7)';
			ctx.fillRect(0, 0, w, h);
			ctx.globalCompositeOperation = op;
			ctx.globalAlpha = 0.9;
			ctx.fillStyle = ctx.createPattern(patSrc, 'repeat');
			if (!useRef) {
				ctx.beginPath();
				ctx.rect(4, 5, 22, 20);
				ctx.fill();
			} else {
				for (let py = 5; py < 25; py++) {
					const sy = py % 8;
					for (let px = 4; px < 26; px++) {
						const sx = px % 8;
						const idx = (sy * 8 + sx) * 4;
						ctx._blendPixel(
							(py * w + px) * 4,
							sBuf[idx],
							sBuf[idx + 1],
							sBuf[idx + 2],
							(sBuf[idx + 3] / 255) * 0.9,
						);
					}
				}
			}
			return c.getPixelBuffer();
		};
		assert.equal(
			diffPixels(runFillPath(false), runFillPath(true)),
			0,
			`fill mismatch for op=${op}`,
		);

		const runStroke = (useRef) => {
			const c = new VirtualOffscreenCanvas(w, h);
			const ctx = c.getContext('2d');
			ctx.fillStyle = 'rgba(50, 140, 90, 0.85)';
			ctx.fillRect(0, 0, w, h);
			ctx.globalCompositeOperation = op;
			ctx.globalAlpha = 0.8;
			ctx.lineWidth = 8;
			ctx.lineCap = 'butt';
			ctx.strokeStyle = ctx.createPattern(patSrc, 'repeat');
			if (!useRef) {
				ctx.beginPath();
				ctx.moveTo(4, 16);
				ctx.lineTo(28, 16);
				ctx.stroke();
			} else {
				for (let py = 12; py < 20; py++) {
					const sy = py % 8;
					for (let px = 4; px < 28; px++) {
						const sx = px % 8;
						const idx = (sy * 8 + sx) * 4;
						ctx._blendPixel(
							(py * w + px) * 4,
							sBuf[idx],
							sBuf[idx + 1],
							sBuf[idx + 2],
							(sBuf[idx + 3] / 255) * 0.8,
						);
					}
				}
			}
			return c.getPixelBuffer();
		};
		assert.equal(
			diffPixels(runStroke(false), runStroke(true)),
			0,
			`stroke mismatch for op=${op}`,
		);
	}
});
