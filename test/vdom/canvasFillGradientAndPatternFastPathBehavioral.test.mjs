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

test('opaque linearGradient fill() u32 fast path matches _sampleStyle + _blendPixel across roundRect, evenodd, and clip', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 150;
	const h = 100;

	for (const { rule, clip } of [
		{ rule: 'nonzero', clip: false },
		{ rule: 'evenodd', clip: false },
		{ rule: 'nonzero', clip: true },
		{ rule: 'evenodd', clip: true },
	]) {
		const run = (useRef) => {
			const c = new VirtualOffscreenCanvas(w, h);
			const ctx = c.getContext('2d');
			ctx.fillStyle = '#142434';
			ctx.fillRect(0, 0, w, h);
			if (clip) {
				ctx.beginPath();
				ctx.rect(20, 14, 110, 72);
				ctx.clip();
			}
			const g = ctx.createLinearGradient(10, 10, 140, 90);
			g.addColorStop(0, '#ee4422');
			g.addColorStop(0.5, '#44cc66');
			g.addColorStop(1, '#2266ee');
			ctx.fillStyle = g;
			ctx.beginPath();
			ctx.roundRect(10, 10, 130, 80, 16);
			ctx.rect(45, 30, 60, 40);
			if (useRef) {
				ctx._rasterizeFillSubpaths(
					ctx._path.getSubpaths(),
					rule,
					(idx, px, py) => {
						const col = ctx._sampleStyle(g, ctx._state.fillColor, px, py);
						ctx._blendPixel(idx, col.r, col.g, col.b, col.a);
					},
					false,
					null,
				);
			} else {
				ctx.fill(rule);
			}
			return c.getPixelBuffer();
		};
		assert.deepEqual(run(false), run(true), `${rule} clip=${clip}`);
	}
});
