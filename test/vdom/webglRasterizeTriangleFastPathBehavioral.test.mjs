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

test('WebGL _rasterizeTriangle edge stepping preserves triangle fill, scissor, and colorMask parity', async () => {
	const { VirtualWebGLRenderingContext } = await loadWebGl();
	const gl = new VirtualWebGLRenderingContext({ width: 16, height: 16 });
	gl.viewport(0, 0, 16, 16);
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
		'void main() { gl_FragColor = vec4(1.0, 1.0, 1.0, 1.0); }',
	);
	gl.compileShader(fs);
	const prog = gl.createProgram();
	gl.attachShader(prog, vs);
	gl.attachShader(prog, fs);
	gl.linkProgram(prog);
	gl.useProgram(prog);

	const buf = gl.createBuffer();
	gl.bindBuffer(gl.ARRAY_BUFFER, buf);
	gl.bufferData(
		gl.ARRAY_BUFFER,
		new Float32Array([-0.8, -0.8, 0.8, -0.8, 0.0, 0.8]),
		gl.STATIC_DRAW,
	);
	gl.enableVertexAttribArray(0);
	gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

	// Default draw color fills interior and leaves outside corners untouched.
	gl.drawArrays(gl.TRIANGLES, 0, 3);
	const px = new Uint8Array(4);
	gl.readPixels(8, 5, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
	assert.deepEqual([...px], [255, 255, 255, 255]);
	gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
	assert.deepEqual([...px], [0, 0, 0, 255]);
	gl.readPixels(15, 15, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
	assert.deepEqual([...px], [0, 0, 0, 255]);

	// Masked draw only clears/writes allowed channels.
	gl.colorMask(false, true, false, false);
	gl.clearColor(0, 0, 0, 0);
	gl.clear(gl.COLOR_BUFFER_BIT);
	gl.colorMask(true, true, true, true);
	gl.readPixels(8, 5, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
	assert.deepEqual([...px], [255, 0, 255, 255]);

	// Scissor restricts rasterization to clip box.
	gl.clearColor(0, 0, 0, 1);
	gl.clear(gl.COLOR_BUFFER_BIT);
	gl.enable(gl.SCISSOR_TEST);
	gl.scissor(0, 0, 6, 6);
	gl.drawArrays(gl.TRIANGLES, 0, 3);
	gl.disable(gl.SCISSOR_TEST);
	gl.readPixels(8, 8, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
	assert.deepEqual([...px], [0, 0, 0, 255]);
	gl.readPixels(3, 3, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
	assert.deepEqual([...px], [255, 255, 255, 255]);
});
