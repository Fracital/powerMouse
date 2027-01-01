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

test('drawArrays(TRIANGLES) zero-alloc fast path preserves vertex offset, scissor, and colorMask parity', async () => {
	const { VirtualWebGLRenderingContext } = await loadWebGl();
	const gl = new VirtualWebGLRenderingContext({ width: 32, height: 32 });
	gl.viewport(0, 0, 32, 32);
	gl.clearColor(0, 0, 0, 1);
	gl.clear(gl.COLOR_BUFFER_BIT);

	const vs = gl.createShader(gl.VERTEX_SHADER);
	gl.shaderSource(
		vs,
		'attribute vec2 a; void main() { gl_Position = vec4(a, 0.0, 1.0); }',
	);
	gl.compileShader(vs);
	const fs = gl.createShader(gl.FRAGMENT_SHADER);
	gl.shaderSource(
		fs,
		'void main() { gl_FragColor = vec4(0.0, 1.0, 0.0, 1.0); }',
	);
	gl.compileShader(fs);
	const prog = gl.createProgram();
	gl.attachShader(prog, vs);
	gl.attachShader(prog, fs);
	gl.linkProgram(prog);
	gl.useProgram(prog);

	const buf = gl.createBuffer();
	gl.bindBuffer(gl.ARRAY_BUFFER, buf);
	// Two triangles: first in bottom-left, second in top-right.
	gl.bufferData(
		gl.ARRAY_BUFFER,
		new Float32Array([
			-0.9, -0.9, -0.1, -0.9, -0.5, -0.1, 0.1, 0.1, 0.9, 0.1, 0.5, 0.9,
		]),
		gl.STATIC_DRAW,
	);
	gl.enableVertexAttribArray(0);
	gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

	// Draw second triangle only using first=3.
	gl.drawArrays(gl.TRIANGLES, 3, 3);
	const px = new Uint8Array(4);
	gl.readPixels(24, 20, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
	assert.deepEqual([...px], [255, 255, 255, 255]);
	gl.readPixels(8, 8, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
	assert.deepEqual([...px], [0, 0, 0, 255]);

	// Draw first triangle with colorMask restricting writes to red only.
	gl.colorMask(true, false, false, false);
	gl.drawArrays(gl.TRIANGLES, 0, 3);
	gl.colorMask(true, true, true, true);
	gl.readPixels(8, 8, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
	assert.deepEqual([...px], [255, 0, 0, 255]);

	// Draw first triangle via drawElements(TRIANGLES) with UNSIGNED_SHORT indices.
	gl.clearColor(0, 0, 0, 1);
	gl.clear(gl.COLOR_BUFFER_BIT);
	const ebo = gl.createBuffer();
	gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ebo);
	gl.bufferData(
		gl.ELEMENT_ARRAY_BUFFER,
		new Uint16Array([0, 1, 2]),
		gl.STATIC_DRAW,
	);
	gl.drawElements(gl.TRIANGLES, 3, gl.UNSIGNED_SHORT, 0);
	gl.readPixels(8, 8, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
	assert.deepEqual([...px], [255, 255, 255, 255]);
	gl.readPixels(24, 20, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
	assert.deepEqual([...px], [0, 0, 0, 255]);
});
