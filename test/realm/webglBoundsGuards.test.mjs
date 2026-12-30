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

test('WebGL viewport, scissor, bufferData, and vertexAttribPointer reject NaN/Infinity/float bounds', async () => {
	const { VirtualWebGLRenderingContext } = await loadModule();
	const gl = new VirtualWebGLRenderingContext({ width: 100, height: 100 });

	gl.viewport(0, 0, Number.NaN, 100);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.viewport(Number.POSITIVE_INFINITY, 0, 100, 100);
	assert.equal(gl.getError(), gl.INVALID_VALUE);

	gl.scissor(0, 0, 100, Number.NaN);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.scissor(0, Number.NEGATIVE_INFINITY, 100, 100);
	assert.equal(gl.getError(), gl.INVALID_VALUE);

	const buf = gl.createBuffer();
	gl.bindBuffer(gl.ARRAY_BUFFER, buf);
	gl.bufferData(gl.ARRAY_BUFFER, Number.NaN, gl.STATIC_DRAW);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.bufferData(gl.ARRAY_BUFFER, Number.POSITIVE_INFINITY, gl.STATIC_DRAW);
	assert.equal(gl.getError(), gl.INVALID_VALUE);

	gl.vertexAttribPointer(Number.NaN, 3, gl.FLOAT, false, 0, 0);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.vertexAttribPointer(0, 2.5, gl.FLOAT, false, 0, 0);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.vertexAttribPointer(0, 3, gl.FLOAT, false, Number.NaN, 0);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, Number.POSITIVE_INFINITY);
	assert.equal(gl.getError(), gl.INVALID_VALUE);

	// Valid calls succeed with NO_ERROR.
	gl.viewport(0, 0, 64, 64);
	gl.scissor(0, 0, 64, 64);
	gl.bufferData(gl.ARRAY_BUFFER, 32, gl.STATIC_DRAW);
	gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
	assert.equal(gl.getError(), gl.NO_ERROR);
});
