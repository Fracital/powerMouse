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

test('_rasterizeStrokeSegment opaque u32 fast path matches clipped fallback for butt, square, and round caps', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 160;
	const h = 120;

	const run = (cap, useFallback) => {
		const c = new VirtualOffscreenCanvas(w, h);
		const ctx = c.getContext('2d');
		if (useFallback) {
			ctx.beginPath();
			ctx.rect(0, 0, w, h);
			ctx.clip();
		}
		ctx.strokeStyle = '#3399ee';
		ctx.lineWidth = 6;
		ctx.lineCap = cap;
		ctx.beginPath();
		ctx.moveTo(20, 20);
		ctx.lineTo(140, 30);
		ctx.lineTo(130, 100);
		ctx.lineTo(25, 90);
		ctx.closePath();
		ctx.stroke();
		return c.getPixelBuffer();
	};

	assert.deepEqual(run('butt', false), run('butt', true));
	assert.deepEqual(run('square', false), run('square', true));
	assert.deepEqual(run('round', false), run('round', true));
});

test('_rasterizeStrokeSegment opaque u32 fast path honors partial clipMask for butt and square caps', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 160;
	const h = 120;

	for (const cap of ['butt', 'square']) {
		const fastCanvas = new VirtualOffscreenCanvas(w, h);
		const fastCtx = fastCanvas.getContext('2d');
		fastCtx.fillStyle = '#102030';
		fastCtx.fillRect(0, 0, w, h);
		fastCtx.beginPath();
		fastCtx.rect(40, 20, 80, 65);
		fastCtx.clip();
		fastCtx.strokeStyle = '#3399ee';
		fastCtx.lineWidth = 6;
		fastCtx.lineCap = cap;
		fastCtx.beginPath();
		fastCtx.moveTo(15, 25);
		fastCtx.lineTo(145, 35);
		fastCtx.lineTo(135, 105);
		fastCtx.lineTo(20, 95);
		fastCtx.closePath();
		fastCtx.stroke();

		const refCanvas = new VirtualOffscreenCanvas(w, h);
		const refCtx = refCanvas.getContext('2d');
		refCtx.fillStyle = '#102030';
		refCtx.fillRect(0, 0, w, h);
		refCtx.beginPath();
		refCtx.rect(40, 20, 80, 65);
		refCtx.clip();
		refCtx.strokeStyle = '#3399ee';
		refCtx.lineWidth = 6;
		refCtx.lineCap = cap;
		refCtx.globalCompositeOperation = 'source-atop';
		refCtx.beginPath();
		refCtx.moveTo(15, 25);
		refCtx.lineTo(145, 35);
		refCtx.lineTo(135, 105);
		refCtx.lineTo(20, 95);
		refCtx.closePath();
		refCtx.stroke();

		const fastBuf = fastCanvas.getPixelBuffer();
		assert.deepEqual(fastBuf, refCanvas.getPixelBuffer());

		// Outside clip rect remains background color (#102030).
		for (let py = 0; py < h; py++) {
			for (let px = 0; px < w; px++) {
				if (px < 40 || px >= 120 || py < 20 || py >= 85) {
					const off = (py * w + px) * 4;
					assert.equal(fastBuf[off], 0x10);
					assert.equal(fastBuf[off + 1], 0x20);
					assert.equal(fastBuf[off + 2], 0x30);
					assert.equal(fastBuf[off + 3], 0xff);
				}
			}
		}
	}
});

test('_rasterizeStrokeSegment translucent u32 fast path matches _blendPixel across empty, opaque, partial dst, and clip', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 160;
	const h = 120;

	for (const { cap, clip } of [
		{ cap: 'butt', clip: false },
		{ cap: 'square', clip: false },
		{ cap: 'round', clip: false },
		{ cap: 'butt', clip: true },
		{ cap: 'square', clip: true },
		{ cap: 'round', clip: true },
	]) {
		const run = (useRef) => {
			const c = new VirtualOffscreenCanvas(w, h);
			const ctx = c.getContext('2d');
			// Left third: empty (alpha 0)
			// Middle third: opaque (#224466)
			ctx.fillStyle = '#224466';
			ctx.fillRect(50, 0, 55, h);
			// Right third: partial alpha
			ctx.fillStyle = 'rgba(20, 120, 80, 0.4)';
			ctx.fillRect(105, 0, 55, h);

			if (clip) {
				ctx.beginPath();
				ctx.rect(25, 18, 110, 82);
				ctx.clip();
			}
			ctx.strokeStyle = 'rgba(51, 153, 238, 0.5)';
			ctx.globalAlpha = 0.8;
			ctx.lineWidth = 6;
			ctx.lineCap = cap;
			ctx.beginPath();
			ctx.moveTo(15, 25);
			ctx.lineTo(145, 35);
			ctx.lineTo(135, 105);
			ctx.lineTo(20, 95);
			ctx.closePath();

			if (useRef) {
				const origStyle = ctx._state.strokeStyle;
				const color = ctx._state.strokeColor;
				const origSample = ctx._sampleStyle.bind(ctx);
				ctx._sampleStyle = () => color;
				ctx._state.strokeStyle = { __ref: origStyle };
				ctx.stroke();
				ctx._sampleStyle = origSample;
			} else {
				ctx.stroke();
			}
			return c.getPixelBuffer();
		};
		assert.deepEqual(run(false), run(true), `${cap} clip=${clip}`);
	}

	// Zero alpha is a no-op.
	const base = new VirtualOffscreenCanvas(w, h);
	const bCtx = base.getContext('2d');
	bCtx.fillStyle = '#224466';
	bCtx.fillRect(0, 0, w, h);
	const beforeZero = bCtx.getImageData(0, 0, w, h).data;
	bCtx.globalAlpha = 0;
	bCtx.strokeStyle = '#ff0000';
	bCtx.lineWidth = 6;
	bCtx.strokeRect(20, 20, 80, 60);
	assert.deepEqual(base.getPixelBuffer(), beforeZero);
});

test('_rasterizeStrokeSegment opaque round cap u32 fast path matches _blendPixel fallback', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 160;
	const h = 120;

	const run = (useRef, clip) => {
		const c = new VirtualOffscreenCanvas(w, h);
		const ctx = c.getContext('2d');
		ctx.fillStyle = '#112233';
		ctx.fillRect(0, 0, w, h);
		if (clip) {
			ctx.beginPath();
			ctx.rect(25, 18, 110, 82);
			ctx.clip();
		}
		ctx.strokeStyle = '#ff6633';
		ctx.lineWidth = 8;
		ctx.lineCap = 'round';
		ctx.beginPath();
		ctx.moveTo(20, 25);
		ctx.lineTo(140, 35);
		ctx.lineTo(130, 100);
		ctx.closePath();
		if (useRef) {
			const origStyle = ctx._state.strokeStyle;
			const color = ctx._state.strokeColor;
			const origSample = ctx._sampleStyle.bind(ctx);
			ctx._sampleStyle = () => color;
			ctx._state.strokeStyle = { __ref: origStyle };
			ctx.stroke();
			ctx._sampleStyle = origSample;
		} else {
			ctx.stroke();
		}
		return c.getPixelBuffer();
	};

	assert.deepEqual(run(false, false), run(true, false));
	assert.deepEqual(run(false, true), run(true, true));
});

test('_rasterizeStrokeSegment Porter-Duff u32 fast paths match _blendPixel for copy, destination-out, destination-in, and lighter', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 120;
	const h = 80;

	for (const op of [
		'copy',
		'destination-out',
		'destination-in',
		'lighter',
		'destination-over',
		'source-in',
		'source-out',
		'source-atop',
		'destination-atop',
		'xor',
		'multiply',
		'screen',
		'darken',
		'lighten',
		'overlay',
		'color-dodge',
		'color-burn',
		'hard-light',
		'soft-light',
		'difference',
		'exclusion',
		'hue',
		'saturation',
		'color',
		'luminosity',
	]) {
		for (const ga of [0, 0.5, 1]) {
			for (const cap of ['butt', 'square', 'round']) {
				for (const clip of [false, true]) {
					const make = () => {
						const c = new VirtualOffscreenCanvas(w, h);
						const ctx = c.getContext('2d');
						ctx.fillStyle = '#183048';
						ctx.fillRect(40, 0, 40, h);
						ctx.fillStyle = 'rgba(200, 90, 40, 0.45)';
						ctx.fillRect(80, 0, 40, h);
						if (clip) {
							ctx.beginPath();
							ctx.rect(18, 12, 84, 56);
							ctx.clip();
						}
						ctx.globalCompositeOperation = op;
						ctx.strokeStyle = '#3399ee';
						ctx.lineWidth = 6;
						ctx.lineCap = cap;
						ctx.globalAlpha = ga;
						return { c, ctx };
					};

					const fast = make();
					fast.ctx._rasterizeStrokeSegment(
						{ x: 15, y: 20 },
						{ x: 105, y: 58 },
						3,
					);

					const ref = make();
					const sc = ref.ctx._state.strokeColor;
					const clipMask = ref.ctx._ensureClipMask();
					const p0 = { x: 15, y: 20 };
					const p1 = { x: 105, y: 58 };
					const dx = p1.x - p0.x;
					const dy = p1.y - p0.y;
					const len = Math.sqrt(dx * dx + dy * dy);
					const ux = dx / len;
					const uy = dy / len;
					for (let py = 0; py < h; py++) {
						for (let px = 0; px < w; px++) {
							const pIdx = py * w + px;
							if (clipMask && clipMask[pIdx] === 0) continue;
							const cx = px + 0.5;
							const cy = py + 0.5;
							const rx = cx - p0.x;
							const ry = cy - p0.y;
							const along = rx * ux + ry * uy;
							const perp = Math.abs(-rx * uy + ry * ux);
							let hit;
							if (cap === 'round') {
								hit =
									along < 0
										? Math.hypot(rx, ry) <= 3
										: along > len
											? Math.hypot(cx - p1.x, cy - p1.y) <= 3
											: perp <= 3;
							} else if (cap === 'square') {
								hit = along >= -3 && along <= len + 3 && perp <= 3;
							} else {
								hit = along >= 0 && along <= len && perp <= 3;
							}
							if (hit) {
								ref.ctx._blendPixel(pIdx * 4, sc.r, sc.g, sc.b, sc.a * ga);
							}
						}
					}

					assert.deepEqual(
						fast.c.getPixelBuffer(),
						ref.c.getPixelBuffer(),
						`${op} ga=${ga} cap=${cap} clip=${clip}`,
					);
				}
			}
		}
	}
});
