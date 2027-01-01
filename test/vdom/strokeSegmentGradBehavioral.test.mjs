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

test('_rasterizeStrokeSegmentGrad matches _sampleStyle + _blendPixel across linear/radial/conic, 2/3-stop, ops, caps, ga, and clip', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 48;
	const h = 36;
	const ops = ['source-over', 'multiply', 'screen', 'copy'];
	const caps = ['butt', 'square', 'round'];

	for (const kind of ['linear', 'radial', 'conic']) {
		for (const threeStop of [false, true]) {
			for (const op of ops) {
				for (const cap of caps) {
					const ga = op === 'multiply' ? 0.75 : 1;
					const clip = cap === 'round';
					const run = (useRef) => {
						const c = new VirtualOffscreenCanvas(w, h);
						const ctx = c.getContext('2d');
						ctx.fillStyle = '#183048';
						ctx.fillRect(0, 0, 24, h);
						ctx.fillStyle = 'rgba(200, 110, 60, 0.5)';
						ctx.fillRect(24, 0, 18, h);
						if (clip) {
							ctx.beginPath();
							ctx.rect(8, 6, 32, 24);
							ctx.clip();
						}
						const grad =
							kind === 'linear'
								? ctx.createLinearGradient(4, 4, 44, 32)
								: kind === 'radial'
									? ctx.createRadialGradient(24, 18, 2, 24, 18, 22)
									: ctx.createConicGradient(0.4, 24, 18);
						grad.addColorStop(0, 'rgba(230, 60, 40, 1)');
						if (threeStop) {
							grad.addColorStop(0.5, 'rgba(60, 210, 110, 0.7)');
						}
						grad.addColorStop(1, 'rgba(30, 140, 230, 0.65)');
						ctx.strokeStyle = grad;
						ctx.lineWidth = 8;
						ctx.lineCap = cap;
						ctx.globalCompositeOperation = op;
						ctx.globalAlpha = ga;
						const p0 = { x: 8, y: 10 };
						const p1 = { x: 40, y: 26 };
						if (!useRef) {
							ctx.beginPath();
							ctx.moveTo(p0.x, p0.y);
							ctx.lineTo(p1.x, p1.y);
							ctx.stroke();
						} else {
							const clipMask = ctx._ensureClipMask();
							const halfW = 4;
							const dx = p1.x - p0.x;
							const dy = p1.y - p0.y;
							const len = Math.hypot(dx, dy);
							const ux = dx / len;
							const uy = dy / len;
							for (let py = 0; py < h; py++) {
								const cy = py + 0.5;
								for (let px = 0; px < w; px++) {
									const pIdx = py * w + px;
									if (clipMask && clipMask[pIdx] === 0) continue;
									const cx = px + 0.5;
									const rx = cx - p0.x;
									const ry = cy - p0.y;
									const along = rx * ux + ry * uy;
									const perp = Math.abs(-rx * uy + ry * ux);
									let hit;
									if (cap === 'round') {
										const t = Math.max(0, Math.min(1, along / len));
										hit =
											Math.hypot(cx - (p0.x + t * dx), cy - (p0.y + t * dy)) <=
											halfW;
									} else if (cap === 'square') {
										hit =
											along >= -halfW && along <= len + halfW && perp <= halfW;
									} else {
										hit = along >= 0 && along <= len && perp <= halfW;
									}
									if (!hit) continue;
									const col = grad.sample(px + 0.5, py + 0.5);
									ctx._blendPixel(pIdx * 4, col.r, col.g, col.b, col.a * ga);
								}
							}
						}
						return c.getPixelBuffer();
					};
					const actual = run(false);
					const expected = run(true);
					if (threeStop) {
						let maxDiff = 0;
						for (let i = 0; i < actual.length; i++) {
							const d = Math.abs(actual[i] - expected[i]);
							if (d > maxDiff) maxDiff = d;
						}
						assert.ok(
							maxDiff <= 3,
							`stroke grad ${kind} 3stop=${threeStop} ${op} cap=${cap}: maxDiff=${maxDiff}`,
						);
					} else {
						assert.deepEqual(
							actual,
							expected,
							`stroke grad ${kind} 3stop=${threeStop} ${op} cap=${cap}`,
						);
					}
				}
			}
		}
	}
});
