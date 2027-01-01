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
				const clipMask = ctx._state.clipMask;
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
