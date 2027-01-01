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

function diff(a, b) {
	let max = 0;
	for (let i = 0; i < a.length; i++) {
		const d = Math.abs(a[i] - b[i]);
		if (d > max) max = d;
	}
	return max;
}

test('axis-aligned clipRect fast path matches full clipMask across nested, non-rect, arc, save/restore, empty, and rotated clips', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 64;
	const h = 48;

	// Helper: force full clipMask materialization by drawing a non-rect clip on reference
	const runCase = (fn, forceMask) => {
		const c = new VirtualOffscreenCanvas(w, h);
		const ctx = c.getContext('2d');
		ctx.fillStyle = '#182438';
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
		fn(ctx);
		return { buf: c.getPixelBuffer(), ctx };
	};

	// 1. Single rect clip + fillRect (stays in clipRect, no clipMask allocation)
	const single = runCase((ctx) => {
		ctx.beginPath();
		ctx.rect(10, 8, 30, 22);
		ctx.clip();
		assert.equal(ctx._state.clipMask, null);
		assert.ok(ctx._state.clipRect !== null);
		ctx.fillStyle = '#e05030';
		ctx.fillRect(0, 0, w, h);
	}, false);
	const singleRef = runCase((ctx) => {
		ctx.beginPath();
		ctx.rect(10, 8, 30, 22);
		ctx.clip();
		ctx.fillStyle = '#e05030';
		ctx.fillRect(0, 0, w, h);
	}, true);
	assert.equal(diff(single.buf, singleRef.buf), 0, 'single rect clip');

	// 2. Nested 2 rect clips
	const nested = runCase((ctx) => {
		ctx.beginPath();
		ctx.rect(6, 5, 40, 32);
		ctx.clip();
		ctx.beginPath();
		ctx.rect(20, 12, 36, 30);
		ctx.clip();
		assert.equal(ctx._state.clipMask, null);
		ctx.fillStyle = '#30c080';
		ctx.fillRect(0, 0, w, h);
	}, false);
	const nestedRef = runCase((ctx) => {
		ctx.beginPath();
		ctx.rect(6, 5, 40, 32);
		ctx.clip();
		ctx.beginPath();
		ctx.rect(20, 12, 36, 30);
		ctx.clip();
		ctx.fillStyle = '#30c080';
		ctx.fillRect(0, 0, w, h);
	}, true);
	assert.equal(diff(nested.buf, nestedRef.buf), 0, 'nested rect clips');

	// 3. Rect clip + non-rect (arc) clip materializes mask cleanly
	const rectThenArc = (forceMask) =>
		runCase((ctx) => {
			ctx.beginPath();
			ctx.rect(10, 6, 40, 34);
			ctx.clip();
			ctx.beginPath();
			ctx.arc(30, 24, 16, 0, Math.PI * 2);
			ctx.clip();
			ctx.fillStyle = '#4090f0';
			ctx.fillRect(0, 0, w, h);
		}, forceMask);
	assert.equal(
		diff(rectThenArc(false).buf, rectThenArc(true).buf),
		0,
		'rect + arc clip',
	);

	// 4. Rect clip + arc fill & stroke
	const rectArcDraw = (forceMask) =>
		runCase((ctx) => {
			ctx.beginPath();
			ctx.rect(12, 8, 36, 28);
			ctx.clip();
			ctx.fillStyle = '#f0c030';
			ctx.beginPath();
			ctx.arc(30, 22, 18, 0, Math.PI * 2);
			ctx.fill();
			ctx.strokeStyle = '#ff4090';
			ctx.lineWidth = 4;
			ctx.stroke();
		}, forceMask);
	assert.equal(
		diff(rectArcDraw(false).buf, rectArcDraw(true).buf),
		0,
		'rect clip + arc fill/stroke',
	);

	// 5. save()/restore() isolation
	const saveRestore = (forceMask) =>
		runCase((ctx) => {
			ctx.save();
			ctx.beginPath();
			ctx.rect(10, 10, 20, 20);
			ctx.clip();
			ctx.fillStyle = '#ff0000';
			ctx.fillRect(0, 0, w, h);
			ctx.restore();
			ctx.fillStyle = 'rgba(0, 255, 0, 0.5)';
			ctx.fillRect(0, 0, w, h);
		}, forceMask);
	assert.equal(
		diff(saveRestore(false).buf, saveRestore(true).buf),
		0,
		'save/restore isolation',
	);

	// 6. Empty intersection
	const empty = (forceMask) =>
		runCase((ctx) => {
			ctx.beginPath();
			ctx.rect(2, 2, 10, 10);
			ctx.clip();
			ctx.beginPath();
			ctx.rect(30, 30, 10, 10);
			ctx.clip();
			ctx.fillStyle = '#ffffff';
			ctx.fillRect(0, 0, w, h);
		}, forceMask);
	assert.equal(
		diff(empty(false).buf, empty(true).buf),
		0,
		'empty intersection',
	);

	// 7. Rotated transform falls back to clipMask
	const rotated = (forceMask) =>
		runCase((ctx) => {
			ctx.save();
			ctx.translate(32, 24);
			ctx.rotate(0.4);
			ctx.beginPath();
			ctx.rect(-15, -10, 30, 20);
			ctx.clip();
			ctx.restore();
			ctx.fillStyle = '#80d0ff';
			ctx.fillRect(0, 0, w, h);
		}, forceMask);
	assert.equal(
		diff(rotated(false).buf, rotated(true).buf),
		0,
		'rotated clip fallback',
	);
});
