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
