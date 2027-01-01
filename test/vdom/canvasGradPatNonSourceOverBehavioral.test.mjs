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

function makePatternSource(VirtualOffscreenCanvas) {
	const pat = new VirtualOffscreenCanvas(8, 6);
	const pCtx = pat.getContext('2d');
	pCtx.fillStyle = '#e04030';
	pCtx.fillRect(0, 0, 4, 3);
	pCtx.fillStyle = 'rgba(30, 180, 220, 0.5)';
	pCtx.fillRect(4, 0, 4, 3);
	pCtx.fillStyle = 'rgba(90, 220, 80, 0.75)';
	pCtx.fillRect(0, 3, 4, 3);
	return pat;
}

function seedDst(ctx, w, h) {
	ctx.fillStyle = '#183048';
	ctx.fillRect(0, 0, w >>> 1, h);
	ctx.fillStyle = 'rgba(200, 110, 60, 0.55)';
	ctx.fillRect(w >>> 1, 0, w - (w >>> 1), h);
}

test('fillRect non-source-over gradient matches _blendPixel across linear, radial, conic, ga, and clip', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 40;
	const h = 32;
	const ops = [
		'multiply',
		'screen',
		'overlay',
		'copy',
		'lighter',
		'destination-out',
		'hue',
	];
	for (const kind of ['linear', 'radial', 'conic']) {
		for (const op of ops) {
			for (const ga of [0.7, 1]) {
				for (const clip of [false, true]) {
					const run = (useRef) => {
						const c = new VirtualOffscreenCanvas(w, h);
						const ctx = c.getContext('2d');
						seedDst(ctx, w, h);
						if (clip) {
							ctx.beginPath();
							ctx.rect(6, 5, 28, 22);
							ctx.clip();
						}
						const grad =
							kind === 'linear'
								? ctx.createLinearGradient(4, 4, 34, 28)
								: kind === 'radial'
									? ctx.createRadialGradient(20, 16, 2, 20, 16, 18)
									: ctx.createConicGradient(0.4, 20, 16);
						grad.addColorStop(0, 'rgba(220, 80, 40, 0.85)');
						grad.addColorStop(0.5, 'rgba(40, 200, 120, 0.6)');
						grad.addColorStop(1, 'rgba(60, 100, 240, 1)');
						ctx.fillStyle = grad;
						ctx.globalCompositeOperation = op;
						ctx.globalAlpha = ga;
						if (!useRef) {
							ctx.fillRect(4, 4, 32, 24);
						} else {
							const clipMask = ctx._ensureClipMask();
							for (let py = 4; py < 28; py++) {
								for (let px = 4; px < 36; px++) {
									const pIdx = py * w + px;
									if (clipMask && clipMask[pIdx] === 0) continue;
									const col = grad.sample(px + 0.5, py + 0.5);
									ctx._blendPixel(pIdx * 4, col.r, col.g, col.b, col.a * ga);
								}
							}
						}
						return c.getPixelBuffer();
					};
					assert.deepEqual(
						run(false),
						run(true),
						`fillRect ${kind} ${op} ga=${ga} clip=${clip}`,
					);
				}
			}
		}
	}
});

test('fillRect non-source-over pattern matches _blendPixel across repeat modes and ops', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const patSrc = makePatternSource(VirtualOffscreenCanvas);
	const w = 36;
	const h = 28;
	for (const rep of ['repeat', 'repeat-x', 'repeat-y', 'no-repeat']) {
		for (const op of [
			'multiply',
			'screen',
			'difference',
			'copy',
			'destination-in',
			'xor',
		]) {
			const run = (useRef) => {
				const c = new VirtualOffscreenCanvas(w, h);
				const ctx = c.getContext('2d');
				seedDst(ctx, w, h);
				const pat = ctx.createPattern(patSrc, rep);
				ctx.fillStyle = pat;
				ctx.globalCompositeOperation = op;
				ctx.globalAlpha = 0.8;
				if (!useRef) {
					ctx.fillRect(0, 0, w, h);
				} else {
					const sBuf = patSrc.getPixelBuffer();
					const sw = patSrc.width;
					const sh = patSrc.height;
					for (let py = 0; py < h; py++) {
						if ((rep === 'repeat-x' || rep === 'no-repeat') && py >= sh) {
							continue;
						}
						const sy = py % sh;
						for (let px = 0; px < w; px++) {
							if ((rep === 'repeat-y' || rep === 'no-repeat') && px >= sw) {
								continue;
							}
							const sx = px % sw;
							const sOff = (sy * sw + sx) * 4;
							ctx._blendPixel(
								(py * w + px) * 4,
								sBuf[sOff],
								sBuf[sOff + 1],
								sBuf[sOff + 2],
								(sBuf[sOff + 3] / 255) * 0.8,
							);
						}
					}
				}
				return c.getPixelBuffer();
			};
			assert.deepEqual(run(false), run(true), `fillRect pattern ${rep} ${op}`);
		}
	}
});

test('fill() non-source-over gradient and pattern match _blendPixel on polygon path', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const patSrc = makePatternSource(VirtualOffscreenCanvas);
	const w = 40;
	const h = 32;
	for (const op of [
		'multiply',
		'screen',
		'overlay',
		'destination-atop',
		'color',
	]) {
		for (const mode of ['linear', 'radial', 'pattern']) {
			const run = (useRef) => {
				const c = new VirtualOffscreenCanvas(w, h);
				const ctx = c.getContext('2d');
				seedDst(ctx, w, h);
				const grad =
					mode === 'linear'
						? ctx.createLinearGradient(0, 0, w, h)
						: ctx.createRadialGradient(20, 16, 2, 20, 16, 18);
				grad.addColorStop(0, 'rgba(230, 60, 40, 0.8)');
				grad.addColorStop(1, 'rgba(30, 140, 230, 0.9)');
				const pat = ctx.createPattern(patSrc, 'repeat');
				ctx.fillStyle = mode === 'pattern' ? pat : grad;
				ctx.globalCompositeOperation = op;
				ctx.globalAlpha = 0.75;
				ctx.beginPath();
				ctx.moveTo(4, 4);
				ctx.lineTo(36, 8);
				ctx.lineTo(32, 28);
				ctx.lineTo(6, 24);
				ctx.closePath();
				if (!useRef) {
					ctx.fill();
				} else {
					const sBuf = patSrc.getPixelBuffer();
					const sw = patSrc.width;
					const sh = patSrc.height;
					ctx._rasterizeFillSubpaths(
						ctx._path.getSubpaths(),
						'nonzero',
						(idx, px, py) => {
							if (mode === 'pattern') {
								const sOff = ((py % sh) * sw + (px % sw)) * 4;
								ctx._blendPixel(
									idx,
									sBuf[sOff],
									sBuf[sOff + 1],
									sBuf[sOff + 2],
									(sBuf[sOff + 3] / 255) * 0.75,
								);
							} else {
								const col = grad.sample(px + 0.5, py + 0.5);
								ctx._blendPixel(idx, col.r, col.g, col.b, col.a * 0.75);
							}
						},
						false,
						ctx._state.transform,
					);
				}
				return c.getPixelBuffer();
			};
			assert.deepEqual(run(false), run(true), `fill() ${mode} ${op}`);
		}
	}
});
