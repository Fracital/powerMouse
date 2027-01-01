import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualOffscreenCanvas, VirtualDOMMatrix } from './src/vdom/mdnCanvasGraphics.ts';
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

function makeTile(VirtualOffscreenCanvas) {
	const tile = new VirtualOffscreenCanvas(8, 8);
	const tCtx = tile.getContext('2d');
	tCtx.fillStyle = '#e04030';
	tCtx.fillRect(0, 0, 4, 4);
	tCtx.fillStyle = 'rgba(30, 180, 220, 0.6)';
	tCtx.fillRect(4, 0, 4, 4);
	tCtx.fillStyle = 'rgba(90, 220, 80, 0.85)';
	tCtx.fillRect(0, 4, 4, 4);
	return tile;
}

function maxDiff(a, b) {
	let d = 0;
	for (let i = 0; i < a.length; i++) {
		const diff = Math.abs(a[i] - b[i]);
		if (diff > d) d = diff;
	}
	return d;
}

test('transformed patterns match sample + _blendPixel in _fillRectGradPatOp, fill(), _rasterizeFillGradPatOp, and stroke()', async () => {
	const { VirtualOffscreenCanvas, VirtualDOMMatrix } = await loadModule();
	const tile = makeTile(VirtualOffscreenCanvas);
	const w = 40;
	const h = 32;
	const rot = new VirtualDOMMatrix().translate(10, 6).rotate(28);
	const scale = new VirtualDOMMatrix().scale(1.5, 0.75).translate(2, 3);

	for (const mat of [rot, scale]) {
		for (const rep of ['repeat', 'repeat-x', 'repeat-y', 'no-repeat']) {
			// 1. _fillRectGradPatOp (multiply + source-in)
			for (const op of ['multiply', 'source-in']) {
				const run = (useRef) => {
					const c = new VirtualOffscreenCanvas(w, h);
					const ctx = c.getContext('2d');
					ctx.fillStyle = 'rgba(35, 70, 115, 0.8)';
					ctx.fillRect(0, 0, w, h);
					const pat = ctx.createPattern(tile, rep);
					pat.setTransform(mat);
					ctx.globalCompositeOperation = op;
					ctx.globalAlpha = 0.85;
					ctx.fillStyle = pat;
					if (!useRef) {
						ctx.fillRect(3, 3, 34, 26);
					} else {
						for (let py = 3; py < 29; py++) {
							for (let px = 3; px < 37; px++) {
								const s = pat.sample(px + 0.5, py + 0.5);
								ctx._blendPixel((py * w + px) * 4, s.r, s.g, s.b, s.a * 0.85);
							}
						}
					}
					return c.getPixelBuffer();
				};
				assert.equal(
					maxDiff(run(false), run(true)),
					0,
					`fillRectOp rep=${rep} op=${op}`,
				);
			}

			// 2. fill() source-over + _rasterizeFillGradPatOp (multiply)
			for (const op of ['source-over', 'multiply']) {
				const run = (useRef) => {
					const c = new VirtualOffscreenCanvas(w, h);
					const ctx = c.getContext('2d');
					ctx.fillStyle = 'rgba(40, 80, 60, 0.75)';
					ctx.fillRect(0, 0, w, h);
					ctx.beginPath();
					ctx.rect(5, 4, 30, 24);
					ctx.clip();
					const pat = ctx.createPattern(tile, rep);
					pat.setTransform(mat);
					ctx.globalCompositeOperation = op;
					ctx.globalAlpha = 0.8;
					ctx.fillStyle = pat;
					if (!useRef) {
						ctx.beginPath();
						ctx.rect(3, 2, 34, 28);
						ctx.fill();
					} else {
						const clipMask = ctx._ensureClipMask();
						for (let py = 2; py < 30; py++) {
							for (let px = 3; px < 37; px++) {
								const pIdx = py * w + px;
								if (clipMask[pIdx] === 0) continue;
								const s = pat.sample(px + 0.5, py + 0.5);
								ctx._blendPixel(pIdx * 4, s.r, s.g, s.b, s.a * 0.8);
							}
						}
					}
					return c.getPixelBuffer();
				};
				assert.equal(
					maxDiff(run(false), run(true)),
					0,
					`fill rep=${rep} op=${op}`,
				);
			}

			// 3. stroke() source-over + multiply
			for (const op of ['source-over', 'multiply']) {
				const run = (useRef) => {
					const c = new VirtualOffscreenCanvas(w, h);
					const ctx = c.getContext('2d');
					ctx.fillStyle = 'rgba(50, 60, 90, 0.85)';
					ctx.fillRect(0, 0, w, h);
					const pat = ctx.createPattern(tile, rep);
					pat.setTransform(mat);
					ctx.globalCompositeOperation = op;
					ctx.globalAlpha = 0.8;
					ctx.lineWidth = 8;
					ctx.lineCap = 'butt';
					ctx.strokeStyle = pat;
					if (!useRef) {
						ctx.beginPath();
						ctx.moveTo(4, 16);
						ctx.lineTo(36, 16);
						ctx.stroke();
					} else {
						for (let py = 12; py < 20; py++) {
							for (let px = 4; px < 36; px++) {
								const s = pat.sample(px + 0.5, py + 0.5);
								ctx._blendPixel((py * w + px) * 4, s.r, s.g, s.b, s.a * 0.8);
							}
						}
					}
					return c.getPixelBuffer();
				};
				assert.equal(
					maxDiff(run(false), run(true)),
					0,
					`stroke rep=${rep} op=${op}`,
				);
			}
		}
	}
});
