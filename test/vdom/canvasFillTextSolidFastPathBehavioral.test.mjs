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

test('fillText and strokeText solid u32 fast path matches clipped fallback across alignment, baseline, maxWidth, and translate', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 260;
	const h = 80;

	const run = (draw, useFallback) => {
		const c = new VirtualOffscreenCanvas(w, h);
		const ctx = c.getContext('2d');
		if (useFallback) {
			ctx.beginPath();
			ctx.rect(0, 0, w, h);
			ctx.clip();
		}
		ctx.font = '24px sans-serif';
		ctx.fillStyle = '#ee4422';
		ctx.strokeStyle = '#2288ee';
		draw(ctx);
		return c.getPixelBuffer();
	};

	assert.deepEqual(
		run((c) => c.fillText('HELLO STOMP 123', 10, 40), false),
		run((c) => c.fillText('HELLO STOMP 123', 10, 40), true),
	);
	assert.deepEqual(
		run((c) => {
			c.textAlign = 'center';
			c.textBaseline = 'middle';
			c.translate(5, 3);
			c.fillText('CENTERED', 130, 40, 100);
		}, false),
		run((c) => {
			c.textAlign = 'center';
			c.textBaseline = 'middle';
			c.translate(5, 3);
			c.fillText('CENTERED', 130, 40, 100);
		}, true),
	);
	assert.deepEqual(
		run((c) => c.strokeText('OUTLINE', 10, 50), false),
		run((c) => c.strokeText('OUTLINE', 10, 50), true),
	);
});
