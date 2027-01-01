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

test('translucent linear, radial, and conic gradient fillRect u32 fast paths match sample() across empty, opaque, partial dst, and clip', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const cw = 80;
	const ch = 64;

	const kinds = [
		{
			name: 'linear',
			make: (ctx) => {
				const g = ctx.createLinearGradient(0, 0, cw, ch);
				g.addColorStop(0, '#ff4422');
				g.addColorStop(0.5, '#44cc66');
				g.addColorStop(1, '#2266ee');
				return g;
			},
		},
		{
			name: 'radial',
			make: (ctx) => {
				const g = ctx.createRadialGradient(40, 32, 4, 40, 32, 45);
				g.addColorStop(0, '#ffaa00');
				g.addColorStop(1, '#332288');
				return g;
			},
		},
		{
			name: 'conic',
			make: (ctx) => {
				const g = ctx.createConicGradient(0.4, 40, 32);
				g.addColorStop(0, '#ee2288');
				g.addColorStop(0.5, '#22eecc');
				g.addColorStop(1, '#2222ee');
				return g;
			},
		},
	];

	for (const kind of kinds) {
		for (const clip of [false, true]) {
			const make = () => {
				const c = new VirtualOffscreenCanvas(cw, ch);
				const ctx = c.getContext('2d');
				ctx.fillStyle = '#182838';
				ctx.fillRect(0, 0, 30, ch);
				ctx.fillStyle = 'rgba(200, 100, 50, 0.4)';
				ctx.fillRect(30, 0, 25, ch);
				if (clip) {
					ctx.beginPath();
					ctx.rect(8, 6, 52, 42);
					ctx.clip();
				}
				const grad = kind.make(ctx);
				ctx.fillStyle = grad;
				ctx.globalAlpha = 0.5;
				return { c, ctx, grad };
			};

			const fast = make();
			fast.ctx.fillRect(0, 0, cw, ch);

			const ref = make();
			const clipMask = ref.ctx._ensureClipMask();
			for (let py = 0; py < ch; py++) {
				for (let px = 0; px < cw; px++) {
					const pIdx = py * cw + px;
					if (clipMask && clipMask[pIdx] === 0) continue;
					const col = ref.grad.sample(px + 0.5, py + 0.5);
					ref.ctx._blendPixel(pIdx * 4, col.r, col.g, col.b, col.a * 0.5);
				}
			}

			assert.deepEqual(
				fast.c.getPixelBuffer(),
				ref.c.getPixelBuffer(),
				`${kind.name} alpha05 clip=${clip}`,
			);
		}
	}
});
