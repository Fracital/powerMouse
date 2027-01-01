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

function maxDiff(a, b) {
	let d = 0;
	for (let i = 0; i < a.length; i++) {
		const diff = Math.abs(a[i] - b[i]);
		if (diff > d) d = diff;
	}
	return d;
}

test('_renderTextPatternSourceOver matches fallback across identity/rotated, fill/stroke, pow2/odd tiles, and clip', async () => {
	const { VirtualOffscreenCanvas, VirtualDOMMatrix } = await loadModule();
	const w = 180;
	const h = 48;

	for (const [tw, th] of [
		[16, 16],
		[15, 17],
	]) {
		const tile = new VirtualOffscreenCanvas(tw, th);
		const tCtx = tile.getContext('2d');
		tCtx.fillStyle = '#e04030';
		tCtx.fillRect(0, 0, tw, th);
		tCtx.fillStyle = 'rgba(30, 180, 220, 0.6)';
		tCtx.fillRect(2, 2, tw - 4, th - 4);

		for (const isStroke of [false, true]) {
			for (const rotated of [false, true]) {
				const run = (forceFallback) => {
					const c = new VirtualOffscreenCanvas(w, h);
					const ctx = c.getContext('2d');
					ctx.fillStyle = 'rgba(24, 36, 56, 0.85)';
					ctx.fillRect(0, 0, w, h);
					ctx.beginPath();
					ctx.rect(12, 8, 130, 28);
					ctx.clip();
					ctx.font = '24px sans-serif';
					const pat = ctx.createPattern(tile, 'repeat');
					if (rotated) {
						pat.setTransform(new VirtualDOMMatrix().translate(6, 4).rotate(22));
					}
					if (forceFallback) ctx.globalAlpha = 0.9999999;
					if (isStroke) {
						ctx.strokeStyle = pat;
						ctx.strokeText('HELLO', 10, 32);
					} else {
						ctx.fillStyle = pat;
						ctx.fillText('HELLO', 10, 32);
					}
					return c.getPixelBuffer();
				};
				const diff = maxDiff(run(false), run(true));
				assert.ok(
					diff <= 1,
					`tile=${tw}x${th} stroke=${isStroke} rot=${rotated}: maxDiff=${diff}`,
				);
			}
		}
	}
});

test('_renderTextGradSourceOver strokeOnly matches fallback strokeText', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 180;
	const h = 48;

	const run = (forceFallback) => {
		const c = new VirtualOffscreenCanvas(w, h);
		const ctx = c.getContext('2d');
		ctx.fillStyle = '#182438';
		ctx.fillRect(0, 0, w, h);
		ctx.font = '24px sans-serif';
		const g = ctx.createLinearGradient(8, 8, 160, 36);
		g.addColorStop(0, '#e04030');
		g.addColorStop(0.5, '#28c85a');
		g.addColorStop(1, '#1e6ef0');
		ctx.strokeStyle = g;
		if (forceFallback) ctx.globalAlpha = 0.9999999;
		ctx.strokeText('WORLD', 10, 32);
		return c.getPixelBuffer();
	};
	assert.ok(maxDiff(run(false), run(true)) <= 2);
});
