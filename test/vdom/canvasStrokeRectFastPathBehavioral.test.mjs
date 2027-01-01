import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualOffscreenCanvas, VirtualPath2D } from './src/vdom/mdnCanvasGraphics.ts';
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

test('strokeRect 4-strip u32.fill fast path matches stroke(Path2D) across butt/square caps, lineWidth, translate, and negative sizes', async () => {
	const { VirtualOffscreenCanvas, VirtualPath2D } = await loadModule();
	const w = 160;
	const h = 120;

	const cases = [
		{ name: 'butt_2px', x: 10, y: 12, rw: 120, rh: 80, lw: 2, cap: 'butt' },
		{
			name: 'square_5px',
			x: 20,
			y: 18,
			rw: 100,
			rh: 70,
			lw: 5,
			cap: 'square',
		},
		{
			name: 'translate_odd',
			x: 10,
			y: 10,
			rw: 90,
			rh: 60,
			lw: 3,
			cap: 'butt',
			tx: 5.5,
			ty: 3.25,
		},
		{
			name: 'negative_size',
			x: 130,
			y: 95,
			rw: -80,
			rh: -60,
			lw: 4,
			cap: 'square',
		},
		{
			name: 'clipped_outside',
			x: -10,
			y: -6,
			rw: 200,
			rh: 140,
			lw: 6,
			cap: 'butt',
		},
	];

	for (const tc of cases) {
		const run = (useRef) => {
			const c = new VirtualOffscreenCanvas(w, h);
			const ctx = c.getContext('2d');
			ctx.strokeStyle = '#33aaee';
			ctx.lineWidth = tc.lw;
			ctx.lineCap = tc.cap;
			if (tc.tx || tc.ty) ctx.translate(tc.tx ?? 0, tc.ty ?? 0);
			if (useRef) {
				const p = new VirtualPath2D();
				p.rect(tc.x, tc.y, tc.rw, tc.rh);
				ctx.stroke(p);
			} else {
				ctx.strokeRect(tc.x, tc.y, tc.rw, tc.rh);
			}
			return c.getPixelBuffer();
		};
		assert.deepEqual(run(false), run(true), tc.name);
	}
});

test('strokeRect translucent 4-strip u32 fast path matches stroke(Path2D) across empty/opaque/partial dst and caps', async () => {
	const { VirtualOffscreenCanvas, VirtualPath2D } = await loadModule();
	const w = 160;
	const h = 120;

	for (const cap of ['butt', 'square']) {
		for (const lw of [1, 4, 12]) {
			for (const ga of [0, 0.5]) {
				const run = (useRef) => {
					const c = new VirtualOffscreenCanvas(w, h);
					const ctx = c.getContext('2d');
					ctx.fillStyle = '#183048';
					ctx.fillRect(50, 0, 50, h);
					ctx.fillStyle = 'rgba(200, 90, 40, 0.45)';
					ctx.fillRect(100, 0, 60, h);
					ctx.strokeStyle = 'rgba(51, 170, 238, 0.8)';
					ctx.globalAlpha = ga;
					ctx.lineWidth = lw;
					ctx.lineCap = cap;
					if (useRef) {
						const p = new VirtualPath2D();
						p.rect(20, 16, 120, 84);
						ctx.stroke(p);
					} else {
						ctx.strokeRect(20, 16, 120, 84);
					}
					return c.getPixelBuffer();
				};
				assert.deepEqual(
					run(false),
					run(true),
					`translucent ${cap} lw=${lw} ga=${ga}`,
				);
			}
		}
	}
});
