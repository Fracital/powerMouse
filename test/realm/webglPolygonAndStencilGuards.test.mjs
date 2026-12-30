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

test('WebGL polygonOffset and stencil*Separate reject non-finite values and invalid face enums', async () => {
	const { VirtualWebGLRenderingContext } = await loadModule();
	const gl = new VirtualWebGLRenderingContext({ width: 16, height: 16 });

	gl.polygonOffset(Number.NaN, 1);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.polygonOffset(1, Number.POSITIVE_INFINITY);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.polygonOffset(1, 2);
	assert.equal(gl.getError(), gl.NO_ERROR);

	gl.stencilFuncSeparate(0, gl.ALWAYS, 0, 0xff);
	assert.equal(gl.getError(), gl.INVALID_ENUM);
	gl.stencilFuncSeparate(gl.FRONT, gl.ALWAYS, Number.NaN, 0xff);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.stencilFuncSeparate(gl.FRONT, gl.ALWAYS, Number.POSITIVE_INFINITY, 0xff);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.stencilFuncSeparate(gl.FRONT, gl.ALWAYS, 1, 0xff);
	assert.equal(gl.getError(), gl.NO_ERROR);

	gl.stencilMaskSeparate(0, 0xff);
	assert.equal(gl.getError(), gl.INVALID_ENUM);
	gl.stencilMaskSeparate(gl.BACK, 0xff);
	assert.equal(gl.getError(), gl.NO_ERROR);

	gl.stencilOpSeparate(0, gl.KEEP, gl.KEEP, gl.KEEP);
	assert.equal(gl.getError(), gl.INVALID_ENUM);
	gl.stencilOpSeparate(gl.FRONT_AND_BACK, gl.KEEP, gl.KEEP, gl.REPLACE);
	assert.equal(gl.getError(), gl.NO_ERROR);
});
