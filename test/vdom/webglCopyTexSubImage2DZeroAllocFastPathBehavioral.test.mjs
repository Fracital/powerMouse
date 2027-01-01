import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualWebGLRenderingContext } from './src/vdom/mdnWebGlSvg.ts';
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

test('copyTexSubImage2D zero-alloc direct copy handles in-bounds, out-of-bounds zero-fill, and error checks', async () => {
	const { VirtualWebGLRenderingContext } = await loadModule();
	const gl = new VirtualWebGLRenderingContext(null, {
		width: 32,
		height: 32,
	});
	gl.clearColor(0.2, 0.6, 0.8, 1);
	gl.clear(gl.COLOR_BUFFER_BIT);

	// Unbound texture emits INVALID_OPERATION.
	gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, 8, 8);
	assert.equal(gl.getError(), gl.INVALID_OPERATION);

	const tex = gl.createTexture();
	gl.bindTexture(gl.TEXTURE_2D, tex);
	// Missing level emits INVALID_OPERATION.
	gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, 8, 8);
	assert.equal(gl.getError(), gl.INVALID_OPERATION);

	const init = new Uint8Array(16 * 16 * 4).fill(0xff);
	gl.texImage2D(
		gl.TEXTURE_2D,
		0,
		gl.RGBA,
		16,
		16,
		0,
		gl.RGBA,
		gl.UNSIGNED_BYTE,
		init,
	);

	// Out-of-bounds offset emits INVALID_VALUE.
	gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 12, 0, 0, 0, 8, 8);
	assert.equal(gl.getError(), gl.INVALID_VALUE);

	// Copy with negative source x/y to exercise OOB zero-fill + in-bounds row copy.
	gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 2, 2, -2, -2, 8, 8);
	assert.equal(gl.getError(), gl.NO_ERROR);

	const lvl = tex._levels.get(0);
	const px = (x, y) => {
		const o = (y * 16 + x) * 4;
		return Array.from(lvl.pixels.subarray(o, o + 4));
	};
	// Untouched region remains 0xff.
	assert.deepEqual(px(0, 0), [255, 255, 255, 255]);
	// OOB region inside copied rect is zero-filled.
	assert.deepEqual(px(2, 2), [0, 0, 0, 0]);
	assert.deepEqual(px(3, 4), [0, 0, 0, 0]);
	// In-bounds region matches cleared framebuffer color.
	assert.deepEqual(px(4, 4), [
		Math.round(0.2 * 255),
		Math.round(0.6 * 255),
		Math.round(0.8 * 255),
		255,
	]);
});
