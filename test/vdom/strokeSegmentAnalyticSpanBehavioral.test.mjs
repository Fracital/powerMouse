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

function refStrokeSegment(ctx, p0, p1, lw, cap, r, g, b, alpha, clipMask) {
	const w = ctx.canvas.width;
	const h = ctx.canvas.height;
	const buf = ctx.canvas.getPixelBuffer();
	const halfW = lw * 0.5;
	const dx = p1.x - p0.x;
	const dy = p1.y - p0.y;
	const len = Math.hypot(dx, dy);
	const ux = len > 0 ? dx / len : 1;
	const uy = len > 0 ? dy / len : 0;
	const alongMin = cap === 'square' ? -halfW : 0;
	const alongMax = cap === 'square' ? len + halfW : len;
	const invSrcA = 1 - alpha;
	const pad = halfW + 1;
	const minX = Math.max(0, Math.floor(Math.min(p0.x, p1.x) - pad));
	const maxX = Math.min(w - 1, Math.ceil(Math.max(p0.x, p1.x) + pad));
	const minY = Math.max(0, Math.floor(Math.min(p0.y, p1.y) - pad));
	const maxY = Math.min(h - 1, Math.ceil(Math.max(p0.y, p1.y) + pad));
	for (let py = minY; py <= maxY; py++) {
		const ry = py + 0.5 - p0.y;
		for (let px = minX; px <= maxX; px++) {
			const pIdx = py * w + px;
			if (clipMask && clipMask[pIdx] === 0) continue;
			const rx = px + 0.5 - p0.x;
			const along = rx * ux + ry * uy;
			if (cap === 'round') {
				if (along < 0) {
					if (rx * rx + ry * ry > halfW * halfW) continue;
				} else if (along > len) {
					const rx1 = px + 0.5 - p1.x;
					const ry1 = py + 0.5 - p1.y;
					if (rx1 * rx1 + ry1 * ry1 > halfW * halfW) continue;
				} else {
					const perp = -rx * uy + ry * ux;
					if (perp < -halfW || perp > halfW) continue;
				}
			} else {
				const perp = -rx * uy + ry * ux;
				if (
					along < alongMin ||
					along > alongMax ||
					perp < -halfW ||
					perp > halfW
				)
					continue;
			}
			const off = pIdx * 4;
			if (alpha >= 1 || buf[off + 3] === 0) {
				buf[off] = r;
				buf[off + 1] = g;
				buf[off + 2] = b;
				buf[off + 3] = Math.round(alpha * 255);
			} else if (buf[off + 3] === 255) {
				buf[off] = Math.round(r * alpha + buf[off] * invSrcA);
				buf[off + 1] = Math.round(g * alpha + buf[off + 1] * invSrcA);
				buf[off + 2] = Math.round(b * alpha + buf[off + 2] * invSrcA);
				buf[off + 3] = 255;
			}
		}
	}
}

test('_rasterizeStrokeSegment analytic spans match reference for opaque and translucent butt/square (diffPx=0)', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const segs = [
		[
			{ x: 10, y: 12 },
			{ x: 78, y: 66 },
		],
		[
			{ x: 78, y: 14 },
			{ x: 12, y: 68 },
		],
		[
			{ x: 10, y: 40 },
			{ x: 80, y: 40 },
		],
		[
			{ x: 44, y: 8 },
			{ x: 44, y: 74 },
		],
		[
			{ x: 72, y: 70 },
			{ x: 16, y: 18 },
		],
	];
	for (const cap of ['butt', 'square', 'round']) {
		for (const lw of [4, 14]) {
			for (const alpha of [1, 0.5]) {
				for (const clipped of [false, true]) {
					for (const [p0, p1] of segs) {
						const c1 = new VirtualOffscreenCanvas(96, 96);
						const c2 = new VirtualOffscreenCanvas(96, 96);
						const x1 = c1.getContext('2d');
						const x2 = c2.getContext('2d');
						x1.fillStyle = '#182838';
						x1.fillRect(0, 0, 96, 96);
						x2.fillStyle = '#182838';
						x2.fillRect(0, 0, 96, 96);
						if (clipped) {
							x1.beginPath();
							x1.rect(18, 20, 48, 42);
							x1.clip();
							x2.beginPath();
							x2.rect(18, 20, 48, 42);
							x2.clip();
							x2._ensureClipMask();
						}
						x1.lineWidth = lw;
						x1.lineCap = cap;
						x1.strokeStyle = `rgba(220, 120, 40, ${alpha})`;
						x1.beginPath();
						x1.moveTo(p0.x, p0.y);
						x1.lineTo(p1.x, p1.y);
						x1.stroke();
						refStrokeSegment(
							x2,
							p0,
							p1,
							lw,
							cap,
							220,
							120,
							40,
							alpha,
							clipped ? x2._state.clipMask : null,
						);
						assert.deepEqual(
							c1.getPixelBuffer(),
							c2.getPixelBuffer(),
							`cap=${cap} lw=${lw} alpha=${alpha} clipped=${clipped} ${p0.x},${p0.y}->${p1.x},${p1.y}`,
						);
					}
				}
			}
		}
	}
});
