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

test('WebGL2 draw, divisor, clearBuffer, and uniformMatrix guards reject invalid args', async () => {
	const { VirtualWebGLRenderingContext, VirtualWebGL2RenderingContext } =
		await loadModule();
	const gl = new VirtualWebGL2RenderingContext({ width: 16, height: 16 });
	const gl1 = new VirtualWebGLRenderingContext({ width: 16, height: 16 });

	// drawArrays
	gl.drawArrays(gl.TRIANGLES, Number.NaN, 3);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.drawArrays(gl.TRIANGLES, 0, Number.POSITIVE_INFINITY);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.drawArrays(gl.TRIANGLES, 0, 1.5);
	assert.equal(gl.getError(), gl.INVALID_VALUE);

	// drawElements
	gl.drawElements(gl.TRIANGLES, Number.NaN, gl.UNSIGNED_SHORT, 0);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.drawElements(gl.TRIANGLES, 3, gl.UNSIGNED_SHORT, Number.NaN);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.drawElements(gl.TRIANGLES, Number.POSITIVE_INFINITY, gl.UNSIGNED_SHORT, 0);
	assert.equal(gl.getError(), gl.INVALID_VALUE);

	// drawArraysInstanced / drawElementsInstanced / drawRangeElements
	gl.drawArraysInstanced(gl.TRIANGLES, 0, 3, Number.NaN);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.drawArraysInstanced(gl.TRIANGLES, 0, 3, Number.POSITIVE_INFINITY);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.drawElementsInstanced(gl.TRIANGLES, 3, gl.UNSIGNED_SHORT, 0, Number.NaN);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.drawElementsInstanced(gl.TRIANGLES, 3, gl.UNSIGNED_SHORT, 0, -1);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.drawRangeElements(gl.TRIANGLES, Number.NaN, 2, 3, gl.UNSIGNED_SHORT, 0);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.drawRangeElements(gl.TRIANGLES, -1, 2, 3, gl.UNSIGNED_SHORT, 0);
	assert.equal(gl.getError(), gl.INVALID_VALUE);

	// vertexAttribDivisor
	gl.vertexAttribDivisor(Number.NaN, 1);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.vertexAttribDivisor(0.5, 1);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.vertexAttribDivisor(0, Number.NaN);
	assert.equal(gl.getError(), gl.NO_ERROR);
	assert.equal(gl.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_DIVISOR), 0);
	gl.vertexAttribDivisor(0, Number.POSITIVE_INFINITY);
	assert.equal(gl.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_DIVISOR), 0);

	// ANGLE_instanced_arrays (WebGL 1 extension)
	const ext = gl1.getExtension('ANGLE_instanced_arrays');
	assert.ok(ext);
	ext.vertexAttribDivisorANGLE(Number.NaN, 1);
	assert.equal(gl1.getError(), gl1.INVALID_VALUE);
	ext.drawArraysInstancedANGLE(gl1.TRIANGLES, 0, 3, Number.NaN);
	assert.equal(gl1.getError(), gl1.INVALID_VALUE);
	ext.drawElementsInstancedANGLE(gl1.TRIANGLES, 3, gl1.UNSIGNED_SHORT, 0, -1);
	assert.equal(gl1.getError(), gl1.INVALID_VALUE);

	// clearBufferfv / clearBufferiv / clearBufferuiv srcOffset
	gl.clearBufferfv(gl.COLOR, 0, new Float32Array(4), Number.NaN);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.clearBufferiv(gl.STENCIL, 0, new Int32Array(1), -1);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.clearBufferuiv(gl.COLOR, 0, new Uint32Array(4), 1.5);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.clearBufferfv(gl.COLOR, 0, new Float32Array([0, 0, 0, 1]), 0);
	assert.equal(gl.getError(), gl.NO_ERROR);

	// uniformMatrix* length checks
	const vs = gl.createShader(gl.VERTEX_SHADER);
	gl.shaderSource(
		vs,
		'uniform mat4 u_mat; void main() { gl_Position = vec4(0.0); }',
	);
	gl.compileShader(vs);
	const fs = gl.createShader(gl.FRAGMENT_SHADER);
	gl.shaderSource(fs, 'void main() { gl_FragColor = vec4(1.0); }');
	gl.compileShader(fs);
	const prog = gl.createProgram();
	gl.attachShader(prog, vs);
	gl.attachShader(prog, fs);
	gl.linkProgram(prog);
	gl.useProgram(prog);
	const loc = gl.getUniformLocation(prog, 'u_mat');

	gl.uniformMatrix2fv(loc, false, []);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.uniformMatrix2fv(loc, false, [1, 2, 3]);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.uniformMatrix3fv(loc, false, [1, 2, 3, 4]);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.uniformMatrix4fv(loc, false, [1, 2, 3, 4]);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.uniformMatrix2x3fv(loc, false, [1, 2, 3, 4, 5]);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.uniformMatrix4x3fv(loc, false, [1, 2, 3, 4, 5]);
	assert.equal(gl.getError(), gl.INVALID_VALUE);

	gl.uniformMatrix2fv(loc, false, new Float32Array(4));
	assert.equal(gl.getError(), gl.NO_ERROR);
	gl.uniformMatrix4fv(loc, false, new Float32Array(16));
	assert.equal(gl.getError(), gl.NO_ERROR);
	gl.uniformMatrix2x3fv(loc, false, new Float32Array(6));
	assert.equal(gl.getError(), gl.NO_ERROR);
});
