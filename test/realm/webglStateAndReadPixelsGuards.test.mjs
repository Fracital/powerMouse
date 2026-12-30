import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule() {
	const result = await build({
		entryPoints: ['src/vdom/mdnWebGlSvg.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('WebGL depthRange, lineWidth, and readPixels reject NaN and Infinity', async () => {
	const { VirtualWebGLRenderingContext } = await loadModule();
	const gl = new VirtualWebGLRenderingContext({ width: 16, height: 16 });
	const px = new Uint8Array(16 * 16 * 4);

	gl.depthRange(Number.NaN, 1);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.depthRange(0, Number.POSITIVE_INFINITY);
	assert.equal(gl.getError(), gl.INVALID_VALUE);

	gl.lineWidth(Number.NaN);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.lineWidth(Number.POSITIVE_INFINITY);
	assert.equal(gl.getError(), gl.INVALID_VALUE);

	gl.readPixels(Number.NaN, 0, 4, 4, gl.RGBA, gl.UNSIGNED_BYTE, px);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.readPixels(
		0,
		0,
		Number.POSITIVE_INFINITY,
		4,
		gl.RGBA,
		gl.UNSIGNED_BYTE,
		px,
	);
	assert.equal(gl.getError(), gl.INVALID_VALUE);

	gl.depthRange(0, 1);
	gl.lineWidth(2);
	gl.readPixels(0, 0, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, px);
	assert.equal(gl.getError(), gl.NO_ERROR);
});
