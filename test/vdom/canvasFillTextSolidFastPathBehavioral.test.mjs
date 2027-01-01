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

test('fillText and strokeText solid u32 fast path matches clipped fallback across alignment, baseline, maxWidth, and translate', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 260;
	const h = 80;

	const run = (draw, useFallback) => {
		const c = new VirtualOffscreenCanvas(w, h);
		const ctx = c.getContext('2d');
		if (useFallback) {
			ctx.beginPath();
			ctx.rect(0, 0, w, h);
			ctx.clip();
		}
		ctx.font = '24px sans-serif';
		ctx.fillStyle = '#ee4422';
		ctx.strokeStyle = '#2288ee';
		draw(ctx);
		return c.getPixelBuffer();
	};

	assert.deepEqual(
		run((c) => c.fillText('HELLO STOMP 123', 10, 40), false),
		run((c) => c.fillText('HELLO STOMP 123', 10, 40), true),
	);
	assert.deepEqual(
		run((c) => {
			c.textAlign = 'center';
			c.textBaseline = 'middle';
			c.translate(5, 3);
			c.fillText('CENTERED', 130, 40, 100);
		}, false),
		run((c) => {
			c.textAlign = 'center';
			c.textBaseline = 'middle';
			c.translate(5, 3);
			c.fillText('CENTERED', 130, 40, 100);
		}, true),
	);
	assert.deepEqual(
		run((c) => c.strokeText('OUTLINE', 10, 50), false),
		run((c) => c.strokeText('OUTLINE', 10, 50), true),
	);
});

test('clipped fillText and strokeText solid u32 fast path matches rotated fallback', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 220;
	const h = 80;

	const run = (draw, useClip) => {
		const c = new VirtualOffscreenCanvas(w, h);
		const ctx = c.getContext('2d');
		ctx.fillStyle = '#112233';
		ctx.fillRect(0, 0, w, h);
		if (useClip) {
			ctx.beginPath();
			ctx.rect(28, 16, 110, 38);
			ctx.clip();
		}
		ctx.font = '22px sans-serif';
		ctx.fillStyle = '#ee4422';
		ctx.strokeStyle = '#2288ee';
		draw(ctx);
		return c.getPixelBuffer();
	};

	const clippedFill = run((c) => c.fillText('CLIPPED TEXT', 10, 46), true);
	const unclippedFill = run((c) => c.fillText('CLIPPED TEXT', 10, 46), false);
	assert.notDeepEqual(clippedFill, unclippedFill);

	// Pixels outside the clip rect must remain untouched (#112233).
	for (let py = 0; py < h; py++) {
		for (let px = 0; px < w; px++) {
			if (px < 28 || px >= 138 || py < 16 || py >= 54) {
				const off = (py * w + px) * 4;
				assert.equal(clippedFill[off], 0x11);
				assert.equal(clippedFill[off + 1], 0x22);
				assert.equal(clippedFill[off + 2], 0x33);
				assert.equal(clippedFill[off + 3], 0xff);
			}
		}
	}

	// Compare clipped fillText against a translucent (0.999) or transformed fallback.
	const refCanvas = new VirtualOffscreenCanvas(w, h);
	const refCtx = refCanvas.getContext('2d');
	refCtx.fillStyle = '#112233';
	refCtx.fillRect(0, 0, w, h);
	refCtx.beginPath();
	refCtx.rect(28, 16, 110, 38);
	refCtx.clip();
	refCtx.font = '22px sans-serif';
	refCtx.fillStyle = '#ee4422';
	refCtx.globalCompositeOperation = 'source-atop';
	refCtx.fillText('CLIPPED TEXT', 10, 46);
	assert.deepEqual(clippedFill, refCanvas.getPixelBuffer());

	// Clipped strokeText matches source-atop fallback on opaque background.
	const strokeFast = run((c) => c.strokeText('CLIPPED', 10, 46), true);
	const strokeRefCanvas = new VirtualOffscreenCanvas(w, h);
	const strokeRefCtx = strokeRefCanvas.getContext('2d');
	strokeRefCtx.fillStyle = '#112233';
	strokeRefCtx.fillRect(0, 0, w, h);
	strokeRefCtx.beginPath();
	strokeRefCtx.rect(28, 16, 110, 38);
	strokeRefCtx.clip();
	strokeRefCtx.font = '22px sans-serif';
	strokeRefCtx.strokeStyle = '#2288ee';
	strokeRefCtx.globalCompositeOperation = 'source-atop';
	strokeRefCtx.strokeText('CLIPPED', 10, 46);
	assert.deepEqual(strokeFast, strokeRefCanvas.getPixelBuffer());
});

test('axis-aligned scaled fillText and strokeText solid u32 fast path matches fallback', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 320;
	const h = 100;

	const cases = [
		{ name: 'scale2x', sx: 2, sy: 2, tx: 4, ty: 6, stroke: false, clip: false },
		{
			name: 'nonuniform',
			sx: 1.5,
			sy: 2.5,
			tx: 3.2,
			ty: 1.7,
			stroke: false,
			clip: false,
		},
		{
			name: 'negativeFlip',
			sx: -1.5,
			sy: 2,
			tx: 260,
			ty: 8,
			stroke: false,
			clip: false,
		},
		{
			name: 'scale2xClippedStroke',
			sx: 2,
			sy: 2,
			tx: 0,
			ty: 0,
			stroke: true,
			clip: true,
		},
	];

	for (const tc of cases) {
		const run = (useFallback) => {
			const c = new VirtualOffscreenCanvas(w, h);
			const ctx = c.getContext('2d');
			ctx.fillStyle = '#0d1b2a';
			ctx.fillRect(0, 0, w, h);
			if (tc.clip) {
				ctx.beginPath();
				ctx.rect(24, 16, 180, 56);
				ctx.clip();
			}
			ctx.translate(tc.tx, tc.ty);
			ctx.scale(tc.sx, tc.sy);
			ctx.font = '12px sans-serif';
			ctx.fillStyle = '#f4a261';
			ctx.strokeStyle = '#2a9d8f';
			if (useFallback) ctx.globalCompositeOperation = 'source-atop';
			if (tc.stroke) {
				ctx.strokeText('HIDPI DPR2', 8, 28);
			} else {
				ctx.fillText('HIDPI DPR2', 8, 28);
			}
			return c.getPixelBuffer();
		};
		assert.deepEqual(run(false), run(true), tc.name);
	}
});
