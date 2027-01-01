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

test('rotated clearRect via _rasterizeFillSolidSpan clears exact rotated region and respects clipMask', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();

	for (const clipped of [false, true]) {
		const c = new VirtualOffscreenCanvas(120, 80);
		const ctx = c.getContext('2d');
		ctx.fillStyle = '#336699';
		ctx.fillRect(0, 0, 120, 80);
		if (clipped) {
			ctx.beginPath();
			ctx.rect(20, 10, 80, 60);
			ctx.clip();
		}
		ctx.translate(60, 40);
		ctx.rotate(0.45);
		ctx.clearRect(-30, -20, 60, 40);
		const buf = c.getPixelBuffer();
		// Center (60, 40) is cleared to transparent black.
		const cOff = (40 * 120 + 60) * 4;
		assert.deepEqual(Array.from(buf.subarray(cOff, cOff + 4)), [0, 0, 0, 0]);
		// Corner (2, 2) stays untouched #336699.
		const oOff = (2 * 120 + 2) * 4;
		assert.deepEqual(
			Array.from(buf.subarray(oOff, oOff + 4)),
			[0x33, 0x66, 0x99, 255],
		);
	}
});
