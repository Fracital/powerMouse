import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebGl() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/mdnWebGlSvg.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(url);
}

test('WebGL clear and readPixels fast paths preserve scissor, colorMask, and OOB parity', async () => {
	const { VirtualWebGLRenderingContext } = await loadWebGl();
	const gl = new VirtualWebGLRenderingContext({ width: 8, height: 6 });

	// Full clear.
	gl.clearColor(1, 0.5, 0, 1);
	gl.clear(gl.COLOR_BUFFER_BIT);
	const full = new Uint8Array(8 * 6 * 4);
	gl.readPixels(0, 0, 8, 6, gl.RGBA, gl.UNSIGNED_BYTE, full);
	assert.deepEqual([...full.slice(0, 4)], [255, 128, 0, 255]);
	assert.deepEqual([...full.slice(full.length - 4)], [255, 128, 0, 255]);

	// Scissored clear.
	gl.enable(gl.SCISSOR_TEST);
	gl.scissor(2, 1, 3, 2);
	gl.clearColor(0, 0, 1, 1);
	gl.clear(gl.COLOR_BUFFER_BIT);
	gl.disable(gl.SCISSOR_TEST);
	const sc = new Uint8Array(4);
	gl.readPixels(2, 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, sc);
	assert.deepEqual([...sc], [0, 0, 255, 255]);
	gl.readPixels(1, 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, sc);
	assert.deepEqual([...sc], [255, 128, 0, 255]);
	gl.readPixels(5, 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, sc);
	assert.deepEqual([...sc], [255, 128, 0, 255]);

	// colorMask fallback preserves masked channels.
	gl.colorMask(true, false, false, false);
	gl.clearColor(0, 1, 1, 0);
	gl.clear(gl.COLOR_BUFFER_BIT);
	gl.colorMask(true, true, true, true);
	gl.readPixels(2, 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, sc);
	assert.deepEqual([...sc], [0, 0, 255, 255]);
	gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, sc);
	assert.deepEqual([...sc], [0, 128, 0, 255]);

	// OOB readPixels zeroes uncovered pixels and copies in-bounds overlap.
	const oob = new Uint8Array(4 * 3 * 4).fill(99);
	gl.readPixels(-1, -1, 4, 3, gl.RGBA, gl.UNSIGNED_BYTE, oob);
	assert.deepEqual([...oob.slice(0, 4)], [0, 0, 0, 0]);
	const px11 = (1 * 4 + 1) * 4;
	assert.deepEqual([...oob.slice(px11, px11 + 4)], [0, 128, 0, 255]);

	// RGB and ALPHA fast paths preserve OOB zero-fill and in-bounds values.
	const rgb = new Uint8Array(4 * 3 * 3).fill(99);
	gl.readPixels(-1, -1, 4, 3, gl.RGB, gl.UNSIGNED_BYTE, rgb);
	assert.deepEqual([...rgb.slice(0, 3)], [0, 0, 0]);
	const rgb11 = (1 * 4 + 1) * 3;
	assert.deepEqual([...rgb.slice(rgb11, rgb11 + 3)], [0, 128, 0]);

	const alpha = new Uint8Array(4 * 3).fill(99);
	gl.readPixels(-1, -1, 4, 3, gl.ALPHA, gl.UNSIGNED_BYTE, alpha);
	assert.equal(alpha[0], 0);
	assert.equal(alpha[1 * 4 + 1], 255);

	// FLOAT fast paths match byte/255 conversion and OOB zero-fill.
	const fRgba = new Float32Array(4 * 3 * 4).fill(9);
	gl.readPixels(-1, -1, 4, 3, gl.RGBA, gl.FLOAT, fRgba);
	assert.equal(fRgba[0], 0);
	assert.equal(fRgba[px11 + 1], Math.fround(128 / 255));
	assert.equal(fRgba[px11 + 3], 1);

	const fRgb = new Float32Array(4 * 3 * 3).fill(9);
	gl.readPixels(-1, -1, 4, 3, gl.RGB, gl.FLOAT, fRgb);
	assert.equal(fRgb[0], 0);
	assert.equal(fRgb[rgb11 + 1], Math.fround(128 / 255));

	const fAlpha = new Float32Array(4 * 3).fill(9);
	gl.readPixels(-1, -1, 4, 3, gl.ALPHA, gl.FLOAT, fAlpha);
	assert.equal(fAlpha[0], 0);
	assert.equal(fAlpha[1 * 4 + 1], 1);
});
