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

test('direct repeat-pattern fillRect fast path matches clipped fallback for opaque and translucent tiles', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const tile = new VirtualOffscreenCanvas(16, 16);
	const tCtx = tile.getContext('2d');
	tCtx.fillStyle = '#336699';
	tCtx.fillRect(0, 0, 16, 16);
	tCtx.fillStyle = '#ff9900';
	tCtx.fillRect(0, 0, 8, 8);
	tCtx.fillStyle = 'rgba(0, 220, 120, 0.5)';
	tCtx.fillRect(8, 8, 8, 8);

	const run = (useFallback, x, y, w, h) => {
		const c = new VirtualOffscreenCanvas(80, 50);
		const ctx = c.getContext('2d');
		ctx.fillStyle = 'rgba(40, 20, 60, 0.6)';
		ctx.fillRect(0, 0, 80, 50);
		if (useFallback) {
			ctx.beginPath();
			ctx.rect(0, 0, 80, 50);
			ctx.clip();
		}
		ctx.fillStyle = ctx.createPattern(tile, 'repeat');
		ctx.fillRect(x, y, w, h);
		return c.getPixelBuffer();
	};

	assert.deepEqual(run(false, 0, 0, 80, 50), run(true, 0, 0, 80, 50));
	assert.deepEqual(run(false, 5, 7, 60, 35), run(true, 5, 7, 60, 35));
	assert.deepEqual(run(false, -10, -8, 50, 40), run(true, -10, -8, 50, 40));
});

test('direct repeat-pattern fillRect fast path beats clipped path on 200x120 (15r paired/rotated)', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const tile = new VirtualOffscreenCanvas(16, 16);
	const tCtx = tile.getContext('2d');
	tCtx.fillStyle = '#224488';
	tCtx.fillRect(0, 0, 16, 16);
	tCtx.fillStyle = '#ee8822';
	tCtx.fillRect(0, 0, 8, 8);

	const w = 200;
	const h = 120;
	const cFast = new VirtualOffscreenCanvas(w, h);
	const fCtx = cFast.getContext('2d');
	fCtx.fillStyle = fCtx.createPattern(tile, 'repeat');

	const cSlow = new VirtualOffscreenCanvas(w, h);
	const sCtx = cSlow.getContext('2d');
	sCtx.beginPath();
	sCtx.rect(0, 0, w, h);
	sCtx.clip();
	sCtx.fillStyle = sCtx.createPattern(tile, 'repeat');

	const bufF = cFast.getPixelBuffer();
	const bufS = cSlow.getPixelBuffer();
	let sink = 0;
	for (let i = 0; i < 4; i++) {
		fCtx.fillRect(0, 0, w, h);
		sCtx.fillRect(0, 0, w, h);
		sink += bufF[0] + bufS[0];
	}
	const tf = [];
	const ts = [];
	for (let r = 0; r < 15; r++) {
		const mf = () => {
			const t0 = performance.now();
			for (let i = 0; i < 10; i++) {
				fCtx.fillRect(0, 0, w, h);
				sink += bufF[0];
			}
			return ((performance.now() - t0) * 1000) / 10;
		};
		const ms = () => {
			const t0 = performance.now();
			sCtx.fillRect(0, 0, w, h);
			sink += bufS[0];
			return (performance.now() - t0) * 1000;
		};
		if (r % 2 === 0) {
			ts.push(ms());
			tf.push(mf());
		} else {
			tf.push(mf());
			ts.push(ms());
		}
	}
	ts.sort((a, b) => a - b);
	tf.sort((a, b) => a - b);
	assert.ok(sink > 0);
	assert.ok(
		tf[7] < ts[7],
		`200x120: expected fast pattern p50 (${tf[7].toFixed(2)}us) < clipped p50 (${ts[7].toFixed(2)}us)`,
	);
});
