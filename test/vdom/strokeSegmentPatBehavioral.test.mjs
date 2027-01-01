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

test('_rasterizeStrokeSegmentPat matches _blendPixel across repeat modes, ops, caps, ga, and clip', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const patSrc = new VirtualOffscreenCanvas(8, 6);
	const pCtx = patSrc.getContext('2d');
	pCtx.fillStyle = '#e04030';
	pCtx.fillRect(0, 0, 4, 3);
	pCtx.fillStyle = 'rgba(30, 180, 220, 0.55)';
	pCtx.fillRect(4, 0, 4, 3);
	pCtx.fillStyle = 'rgba(90, 220, 80, 0.8)';
	pCtx.fillRect(0, 3, 4, 3);
	const sBuf = patSrc.getPixelBuffer();
	const w = 48;
	const h = 36;

	for (const rep of ['repeat', 'repeat-x', 'repeat-y', 'no-repeat']) {
		for (const op of ['source-over', 'multiply', 'screen', 'copy']) {
			const ga = op === 'multiply' ? 0.75 : 1;
			const cap = rep === 'repeat' ? 'round' : 'butt';
			const clip = rep === 'repeat';
			const run = (useRef) => {
				const c = new VirtualOffscreenCanvas(w, h);
				const ctx = c.getContext('2d');
				ctx.fillStyle = '#183048';
				ctx.fillRect(0, 0, 24, h);
				ctx.fillStyle = 'rgba(200, 110, 60, 0.5)';
				ctx.fillRect(24, 0, 18, h);
				if (clip) {
					ctx.beginPath();
					ctx.rect(6, 5, 36, 26);
					ctx.clip();
				}
				ctx.strokeStyle = ctx.createPattern(patSrc, rep);
				ctx.lineWidth = 8;
				ctx.lineCap = cap;
				ctx.globalCompositeOperation = op;
				ctx.globalAlpha = ga;
				const p0 = { x: 4, y: 4 };
				const p1 = { x: 40, y: 28 };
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
						if ((rep === 'repeat-x' || rep === 'no-repeat') && py >= 6) {
							continue;
						}
						const sy = py % 6;
						const cy = py + 0.5;
						for (let px = 0; px < w; px++) {
							if ((rep === 'repeat-y' || rep === 'no-repeat') && px >= 8) {
								continue;
							}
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
							} else {
								hit = along >= 0 && along <= len && perp <= halfW;
							}
							if (!hit) continue;
							const sx = px % 8;
							const sOff = (sy * 8 + sx) * 4;
							ctx._blendPixel(
								pIdx * 4,
								sBuf[sOff],
								sBuf[sOff + 1],
								sBuf[sOff + 2],
								(sBuf[sOff + 3] / 255) * ga,
							);
						}
					}
				}
				return c.getPixelBuffer();
			};
			assert.deepEqual(
				run(false),
				run(true),
				`stroke pat ${rep} ${op} cap=${cap}`,
			);
		}
	}
});
