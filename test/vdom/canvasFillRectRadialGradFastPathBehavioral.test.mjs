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

test('radialGradient fillRect fast path matches clipped fallback path across multi-stop and zero-delta radii', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 100;
	const h = 60;

	const run = (setup, useFallback) => {
		const c = new VirtualOffscreenCanvas(w, h);
		const ctx = c.getContext('2d');
		if (useFallback) {
			ctx.beginPath();
			ctx.rect(0, 0, w, h);
			ctx.clip();
		}
		setup(ctx);
		return c.getPixelBuffer();
	};

	const multi = (ctx) => {
		const g = ctx.createRadialGradient(50, 30, 5, 50, 30, 45);
		g.addColorStop(0, '#ff0000');
		g.addColorStop(0.5, '#00ff00');
		g.addColorStop(1, '#0000ff');
		ctx.fillStyle = g;
		ctx.fillRect(0, 0, w, h);
	};
	assert.deepEqual(run(multi, false), run(multi, true));

	const sameRadii = (ctx) => {
		const g = ctx.createRadialGradient(40, 25, 20, 40, 25, 20);
		g.addColorStop(0, '#102030');
		g.addColorStop(1, '#e0d040');
		ctx.fillStyle = g;
		ctx.fillRect(0, 0, w, h);
	};
	assert.deepEqual(run(sameRadii, false), run(sameRadii, true));
});

test('radialGradient fillRect fast path beats per-pixel sample() loop on 200x120 (15r paired/rotated)', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 200;
	const h = 120;
	const cFast = new VirtualOffscreenCanvas(w, h);
	const fCtx = cFast.getContext('2d');
	const fg = fCtx.createRadialGradient(100, 60, 10, 100, 60, 110);
	fg.addColorStop(0, '#ff2020');
	fg.addColorStop(0.5, '#20ff20');
	fg.addColorStop(1, '#2020ff');
	fCtx.fillStyle = fg;

	const cSlow = new VirtualOffscreenCanvas(w, h);
	const sCtx = cSlow.getContext('2d');
	const sg = sCtx.createRadialGradient(100, 60, 10, 100, 60, 110);
	sg.addColorStop(0, '#ff2020');
	sg.addColorStop(0.5, '#20ff20');
	sg.addColorStop(1, '#2020ff');
	const slowFill = () => {
		for (let py = 0; py < h; py++) {
			for (let px = 0; px < w; px++) {
				const c = sg.sample(px + 0.5, py + 0.5);
				sCtx._blendPixel((py * w + px) * 4, c.r, c.g, c.b, c.a);
			}
		}
	};

	const bufF = cFast.getPixelBuffer();
	const bufS = cSlow.getPixelBuffer();
	const iters = 12;
	let sink = 0;
	for (let i = 0; i < 4; i++) {
		fCtx.fillRect(0, 0, w, h);
		slowFill();
		sink += bufF[0] + bufS[0];
	}
	const tf = [];
	const ts = [];
	for (let r = 0; r < 15; r++) {
		const mf = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) {
				fCtx.fillRect(0, 0, w, h);
				sink += bufF[0];
			}
			return ((performance.now() - t0) * 1000) / iters;
		};
		const ms = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) {
				slowFill();
				sink += bufS[0];
			}
			return ((performance.now() - t0) * 1000) / iters;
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
		`200x120: expected fast radialGrad p50 (${tf[7].toFixed(2)}us) < sample() p50 (${ts[7].toFixed(2)}us)`,
	);
});
