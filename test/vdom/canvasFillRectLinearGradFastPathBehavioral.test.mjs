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

test('linearGradient fillRect fast path matches clipped fallback path across multi-stop and diagonal gradients', async () => {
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

	const horizontal = (ctx) => {
		const g = ctx.createLinearGradient(0, 0, w, 0);
		g.addColorStop(0, '#ff0000');
		g.addColorStop(0.5, '#00ff00');
		g.addColorStop(1, '#0000ff');
		ctx.fillStyle = g;
		ctx.fillRect(0, 0, w, h);
	};
	assert.deepEqual(run(horizontal, false), run(horizontal, true));

	const diagonal = (ctx) => {
		const g = ctx.createLinearGradient(10, 5, 90, 55);
		g.addColorStop(0, '#102030');
		g.addColorStop(0.3, '#c04080');
		g.addColorStop(1, '#f0e050');
		ctx.fillStyle = g;
		ctx.fillRect(5, 5, 90, 50);
	};
	assert.deepEqual(run(diagonal, false), run(diagonal, true));

	// Translucent stop falls back cleanly and matches clipped path.
	const translucent = (ctx) => {
		const g = ctx.createLinearGradient(0, 0, w, 0);
		g.addColorStop(0, 'rgba(255, 0, 0, 0.5)');
		g.addColorStop(1, 'rgba(0, 0, 255, 1)');
		ctx.fillStyle = g;
		ctx.fillRect(0, 0, w, h);
	};
	assert.deepEqual(run(translucent, false), run(translucent, true));
});

test('linearGradient fillRect fast path beats per-pixel sample() loop on 200x120 (15r paired/rotated)', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 200;
	const h = 120;
	const cFast = new VirtualOffscreenCanvas(w, h);
	const fCtx = cFast.getContext('2d');
	const fg = fCtx.createLinearGradient(0, 0, w, h);
	fg.addColorStop(0, '#ff2020');
	fg.addColorStop(0.5, '#20ff20');
	fg.addColorStop(1, '#2020ff');
	fCtx.fillStyle = fg;

	const cSlow = new VirtualOffscreenCanvas(w, h);
	const sCtx = cSlow.getContext('2d');
	const sg = sCtx.createLinearGradient(0, 0, w, h);
	sg.addColorStop(0, '#ff2020');
	sg.addColorStop(0.5, '#20ff20');
	sg.addColorStop(1, '#2020ff');

	const bufF = cFast.getPixelBuffer();
	const bufS = cSlow.getPixelBuffer();
	const iters = 15;
	let sink = 0;
	const runSlow = () => {
		for (let y = 0; y < h; y++) {
			for (let x = 0; x < w; x++) {
				const col = sg.sample(x + 0.5, y + 0.5);
				const off = (y * w + x) * 4;
				bufS[off] = col.r;
				bufS[off + 1] = col.g;
				bufS[off + 2] = col.b;
				bufS[off + 3] = 255;
			}
		}
		sink += bufS[0];
	};
	for (let i = 0; i < 6; i++) {
		fCtx.fillRect(0, 0, w, h);
		runSlow();
		sink += bufF[0];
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
				runSlow();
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
		`200x120: expected fast linearGrad p50 (${tf[7].toFixed(2)}us) < sample() p50 (${ts[7].toFixed(2)}us)`,
	);
});

test('translucent-stop linear, radial, and conic fillRect u32 fast paths match sample() + _blendPixel', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 96;
	const h = 72;

	for (const kind of ['linear', 'radial', 'conic']) {
		for (const ga of [0.5, 1]) {
			for (const clip of [false, true]) {
				const make = () => {
					const c = new VirtualOffscreenCanvas(w, h);
					const ctx = c.getContext('2d');
					ctx.fillStyle = '#224466';
					ctx.fillRect(32, 0, 32, h);
					ctx.fillStyle = 'rgba(200, 100, 50, 0.45)';
					ctx.fillRect(64, 0, 32, h);
					if (clip) {
						ctx.beginPath();
						ctx.rect(12, 10, 70, 52);
						ctx.clip();
					}
					const g =
						kind === 'linear'
							? ctx.createLinearGradient(8, 6, 88, 66)
							: kind === 'radial'
								? ctx.createRadialGradient(48, 36, 4, 48, 36, 40)
								: ctx.createConicGradient(0.4, 48, 36);
					g.addColorStop(0, 'rgba(255, 0, 0, 0)');
					g.addColorStop(0.5, 'rgba(40, 200, 120, 0.65)');
					g.addColorStop(1, 'rgba(0, 80, 255, 1)');
					ctx.globalAlpha = ga;
					ctx.fillStyle = g;
					return { c, ctx, g };
				};

				const fast = make();
				fast.ctx.fillRect(8, 6, 80, 60);

				const ref = make();
				const clipMask = ref.ctx._ensureClipMask();
				for (let py = 6; py < 66; py++) {
					for (let px = 8; px < 88; px++) {
						const pIdx = py * w + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const col = ref.g.sample(px + 0.5, py + 0.5);
						ref.ctx._blendPixel(pIdx * 4, col.r, col.g, col.b, col.a * ga);
					}
				}

				assert.deepEqual(
					fast.c.getPixelBuffer(),
					ref.c.getPixelBuffer(),
					`${kind} ga=${ga} clip=${clip}`,
				);
			}
		}
	}
});

test('2-stop translucent linear, radial, and conic fillRect u32 fast paths match sample() + _blendPixel', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 96;
	const h = 72;

	for (const kind of ['linear', 'radial', 'conic']) {
		for (const ga of [0.5, 1]) {
			for (const clip of [false, true]) {
				const make = () => {
					const c = new VirtualOffscreenCanvas(w, h);
					const ctx = c.getContext('2d');
					ctx.fillStyle = '#224466';
					ctx.fillRect(32, 0, 32, h);
					ctx.fillStyle = 'rgba(200, 100, 50, 0.45)';
					ctx.fillRect(64, 0, 32, h);
					if (clip) {
						ctx.beginPath();
						ctx.rect(12, 10, 70, 52);
						ctx.clip();
					}
					const g =
						kind === 'linear'
							? ctx.createLinearGradient(8, 6, 88, 66)
							: kind === 'radial'
								? ctx.createRadialGradient(48, 36, 4, 48, 36, 40)
								: ctx.createConicGradient(0.4, 48, 36);
					g.addColorStop(0.1, 'rgba(255, 60, 20, 0.2)');
					g.addColorStop(0.9, 'rgba(20, 120, 255, 0.95)');
					ctx.globalAlpha = ga;
					ctx.fillStyle = g;
					return { c, ctx, g };
				};

				const fast = make();
				fast.ctx.fillRect(8, 6, 80, 60);

				const ref = make();
				const clipMask = ref.ctx._ensureClipMask();
				for (let py = 6; py < 66; py++) {
					for (let px = 8; px < 88; px++) {
						const pIdx = py * w + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const col = ref.g.sample(px + 0.5, py + 0.5);
						ref.ctx._blendPixel(pIdx * 4, col.r, col.g, col.b, col.a * ga);
					}
				}

				assert.deepEqual(
					fast.c.getPixelBuffer(),
					ref.c.getPixelBuffer(),
					`2-stop ${kind} ga=${ga} clip=${clip}`,
				);
			}
		}
	}
});
