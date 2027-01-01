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

test('copyTexImage2D single-alloc stores exact framebuffer RGBA pixels and rejects unbound texture', async () => {
	const { VirtualWebGLRenderingContext } = await loadModule();
	const gl = new VirtualWebGLRenderingContext(null, {
		width: 64,
		height: 64,
	});
	gl.clearColor(0.2, 0.4, 0.6, 1);
	gl.clear(gl.COLOR_BUFFER_BIT);

	// Unbound texture emits INVALID_OPERATION.
	gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 0, 0, 16, 16, 0);
	assert.equal(gl.getError(), gl.INVALID_OPERATION);

	// Bound texture captures exact framebuffer pixels directly without double alloc.
	const tex = gl.createTexture();
	gl.bindTexture(gl.TEXTURE_2D, tex);
	gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 0, 0, 16, 16, 0);
	assert.equal(gl.getError(), gl.NO_ERROR);

	const lvl = tex._levels.get(0);
	assert.ok(lvl);
	assert.equal(lvl.width, 16);
	assert.equal(lvl.height, 16);
	assert.equal(lvl.pixels.length, 16 * 16 * 4);
	assert.equal(lvl.pixels[0], Math.round(0.2 * 255));
	assert.equal(lvl.pixels[1], Math.round(0.4 * 255));
	assert.equal(lvl.pixels[2], Math.round(0.6 * 255));
	assert.equal(lvl.pixels[3], 255);
});
