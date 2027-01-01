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

test('clipped gradient and repeat-pattern fillRect u32 fast paths respect clipMask and match unclipped interior', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 120;
	const h = 80;
	const tile = new VirtualOffscreenCanvas(16, 16);
	const tCtx = tile.getContext('2d');
	tCtx.fillStyle = '#336699';
	tCtx.fillRect(0, 0, 16, 16);
	tCtx.fillStyle = '#ee9922';
	tCtx.fillRect(0, 0, 8, 8);

	const cases = [
		(ctx) => {
			const g = ctx.createLinearGradient(0, 0, w, h);
			g.addColorStop(0, '#ff0000');
			g.addColorStop(1, '#0000ff');
			ctx.fillStyle = g;
		},
		(ctx) => {
			const g = ctx.createRadialGradient(60, 40, 5, 60, 40, 50);
			g.addColorStop(0, '#00ff00');
			g.addColorStop(1, '#ff00ff');
			ctx.fillStyle = g;
		},
		(ctx) => {
			const g = ctx.createConicGradient(0.3, 60, 40);
			g.addColorStop(0, '#ffff00');
			g.addColorStop(1, '#00ffff');
			ctx.fillStyle = g;
		},
		(ctx) => {
			ctx.fillStyle = ctx.createPattern(tile, 'repeat');
		},
	];

	for (const setStyle of cases) {
		const u = new VirtualOffscreenCanvas(w, h);
		const uCtx = u.getContext('2d');
		setStyle(uCtx);
		uCtx.fillRect(0, 0, w, h);

		const c = new VirtualOffscreenCanvas(w, h);
		const cCtx = c.getContext('2d');
		cCtx.beginPath();
		cCtx.rect(20, 15, 80, 50);
		cCtx.clip();
		setStyle(cCtx);
		cCtx.fillRect(0, 0, w, h);

		const ub = u.getPixelBuffer();
		const cb = c.getPixelBuffer();
		for (let y = 0; y < h; y++) {
			for (let x = 0; x < w; x++) {
				const off = (y * w + x) * 4;
				const inside = x >= 20 && x < 100 && y >= 15 && y < 65;
				if (inside) {
					assert.equal(cb[off], ub[off]);
					assert.equal(cb[off + 1], ub[off + 1]);
					assert.equal(cb[off + 2], ub[off + 2]);
					assert.equal(cb[off + 3], ub[off + 3]);
				} else {
					assert.equal(cb[off + 3], 0);
				}
			}
		}
	}
});
