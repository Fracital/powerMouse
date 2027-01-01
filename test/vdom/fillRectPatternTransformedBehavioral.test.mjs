import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualOffscreenCanvas, VirtualDOMMatrix } from './src/vdom/mdnCanvasGraphics.ts';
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

function makeTile(VirtualOffscreenCanvas) {
	const tile = new VirtualOffscreenCanvas(8, 8);
	const tCtx = tile.getContext('2d');
	tCtx.fillStyle = '#e04030';
	tCtx.fillRect(0, 0, 4, 4);
	tCtx.fillStyle = 'rgba(30, 180, 220, 0.6)';
	tCtx.fillRect(4, 0, 4, 4);
	tCtx.fillStyle = 'rgba(90, 220, 80, 0.85)';
	tCtx.fillRect(0, 4, 4, 4);
	return tile;
}

function maxDiff(a, b) {
	let d = 0;
	for (let i = 0; i < a.length; i++) {
		const diff = Math.abs(a[i] - b[i]);
		if (diff > d) d = diff;
	}
	return d;
}

test('transformed fillRect pattern source-over fast path matches sample + _blendPixel across repeat modes, transforms, ga, clip, and singular matrix', async () => {
	const { VirtualOffscreenCanvas, VirtualDOMMatrix } = await loadModule();
	const tile = makeTile(VirtualOffscreenCanvas);
	const w = 40;
	const h = 32;

	const rot = new VirtualDOMMatrix().translate(12, 8).rotate(25);
	const scale = new VirtualDOMMatrix().scale(1.5, 0.75).translate(3, 2);
	const singular = new VirtualDOMMatrix({ a: 0, b: 0, c: 0, d: 0, e: 0, f: 0 });

	const cases = [
		{ name: 'rot_repeat', mat: rot, rep: 'repeat', ga: 1, clip: false },
		{ name: 'scale_repeat', mat: scale, rep: 'repeat', ga: 1, clip: false },
		{ name: 'rot_ga07', mat: rot, rep: 'repeat', ga: 0.7, clip: false },
		{ name: 'rot_norepeat', mat: rot, rep: 'no-repeat', ga: 1, clip: false },
		{ name: 'rot_repeatx', mat: rot, rep: 'repeat-x', ga: 0.85, clip: false },
		{ name: 'rot_repeaty', mat: rot, rep: 'repeat-y', ga: 0.85, clip: false },
		{ name: 'rot_clip', mat: rot, rep: 'repeat', ga: 0.8, clip: true },
		{
			name: 'singular',
			mat: singular,
			rep: 'repeat',
			ga: 1,
			clip: false,
		},
	];

	for (const tc of cases) {
		const run = (useRef) => {
			const c = new VirtualOffscreenCanvas(w, h);
			const ctx = c.getContext('2d');
			ctx.fillStyle = 'rgba(28, 54, 88, 0.7)';
			ctx.fillRect(0, 0, w, h);
			if (tc.clip) {
				ctx.beginPath();
				ctx.rect(5, 4, 30, 24);
				ctx.clip();
			}
			const pat = ctx.createPattern(tile, tc.rep);
			pat.setTransform(tc.mat);
			ctx.globalAlpha = tc.ga;
			ctx.fillStyle = pat;
			if (!useRef) {
				ctx.fillRect(2, 2, 36, 28);
			} else {
				const clipMask = ctx._ensureClipMask();
				for (let py = 2; py < 30; py++) {
					for (let px = 2; px < 38; px++) {
						const pIdx = py * w + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						const s = pat.sample(px + 0.5, py + 0.5);
						ctx._blendPixel(pIdx * 4, s.r, s.g, s.b, s.a * tc.ga);
					}
				}
			}
			return c.getPixelBuffer();
		};
		const diff = maxDiff(run(false), run(true));
		assert.equal(diff, 0, `case ${tc.name}: maxDiff=${diff}`);
	}
});

test('transformed fillRect pattern wrap matches exact modulo on pow2 16x16 and odd 15x17 tiles', async () => {
	const { VirtualOffscreenCanvas, VirtualDOMMatrix } = await loadModule();
	const w = 48;
	const h = 40;
	const mat = new VirtualDOMMatrix().translate(14, 9).rotate(33);

	for (const [tw, th] of [
		[16, 16],
		[15, 17],
	]) {
		const tile = new VirtualOffscreenCanvas(tw, th);
		const tCtx = tile.getContext('2d');
		tCtx.fillStyle = '#c03050';
		tCtx.fillRect(0, 0, tw, th);
		tCtx.fillStyle = 'rgba(20, 200, 140, 0.65)';
		tCtx.fillRect(2, 3, tw - 4, th - 5);
		const sBuf = tile.getPixelBuffer();

		const run = (useRef) => {
			const c = new VirtualOffscreenCanvas(w, h);
			const ctx = c.getContext('2d');
			ctx.fillStyle = 'rgba(30, 50, 90, 0.75)';
			ctx.fillRect(0, 0, w, h);
			const pat = ctx.createPattern(tile, 'repeat');
			pat.setTransform(mat);
			ctx.globalAlpha = 0.7;
			ctx.fillStyle = pat;
			if (!useRef) {
				ctx.fillRect(1, 1, 46, 38);
			} else {
				const inv = mat.inverse();
				for (let py = 1; py < 39; py++) {
					for (let px = 1; px < 47; px++) {
						const cx = px + 0.5;
						const cy = py + 0.5;
						const ux = inv.a * cx + inv.c * cy + inv.e;
						const uy = inv.b * cx + inv.d * cy + inv.f;
						const sx = ((Math.floor(ux) % tw) + tw) % tw;
						const sy = ((Math.floor(uy) % th) + th) % th;
						const idx = (sy * tw + sx) * 4;
						ctx._blendPixel(
							(py * w + px) * 4,
							sBuf[idx],
							sBuf[idx + 1],
							sBuf[idx + 2],
							(sBuf[idx + 3] / 255) * 0.7,
						);
					}
				}
			}
			return c.getPixelBuffer();
		};
		const diff = maxDiff(run(false), run(true));
		assert.equal(diff, 0, `tile ${tw}x${th}: maxDiff=${diff}`);
	}
});
