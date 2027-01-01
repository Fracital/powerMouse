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

function setupQuadStrip(gl) {
	const vs = gl.createShader(gl.VERTEX_SHADER);
	gl.shaderSource(
		vs,
		'attribute vec2 a; void main() { gl_Position = vec4(a,0,1); }',
	);
	gl.compileShader(vs);
	const fs = gl.createShader(gl.FRAGMENT_SHADER);
	gl.shaderSource(fs, 'void main() { gl_FragColor = vec4(1,1,1,1); }');
	gl.compileShader(fs);
	const prog = gl.createProgram();
	gl.attachShader(prog, vs);
	gl.attachShader(prog, fs);
	gl.linkProgram(prog);
	gl.useProgram(prog);

	const vbo = gl.createBuffer();
	gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
	const verts = new Float32Array([-0.5, -0.5, 0.5, -0.5, -0.5, 0.5, 0.5, 0.5]);
	gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
	gl.enableVertexAttribArray(0);
	gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
}

test('WebGL TRIANGLE_STRIP direct fast path matches drawArrays and drawElements output', async () => {
	const { VirtualWebGLRenderingContext } = await loadWebGl();

	const glA = new VirtualWebGLRenderingContext({ width: 32, height: 32 });
	setupQuadStrip(glA);
	glA.clearColor(0, 0, 0, 1);
	glA.clear(glA.COLOR_BUFFER_BIT);
	glA.drawArrays(glA.TRIANGLE_STRIP, 0, 4);
	const pxA = new Uint8Array(32 * 32 * 4);
	glA.readPixels(0, 0, 32, 32, glA.RGBA, glA.UNSIGNED_BYTE, pxA);

	// Center pixel filled, corner pixel untouched.
	const center = (16 * 32 + 16) * 4;
	assert.deepEqual([...pxA.subarray(center, center + 4)], [255, 255, 255, 255]);
	assert.deepEqual([...pxA.subarray(0, 4)], [0, 0, 0, 255]);

	const glB = new VirtualWebGLRenderingContext({ width: 32, height: 32 });
	setupQuadStrip(glB);
	const ebo = glB.createBuffer();
	glB.bindBuffer(glB.ELEMENT_ARRAY_BUFFER, ebo);
	glB.bufferData(
		glB.ELEMENT_ARRAY_BUFFER,
		new Uint16Array([0, 1, 2, 3]),
		glB.STATIC_DRAW,
	);
	glB.clearColor(0, 0, 0, 1);
	glB.clear(glB.COLOR_BUFFER_BIT);
	glB.drawElements(glB.TRIANGLE_STRIP, 4, glB.UNSIGNED_SHORT, 0);
	const pxB = new Uint8Array(32 * 32 * 4);
	glB.readPixels(0, 0, 32, 32, glB.RGBA, glB.UNSIGNED_BYTE, pxB);

	assert.deepEqual(pxB, pxA);
});

test('WebGL TRIANGLE_FAN direct fast path matches drawArrays and drawElements output', async () => {
	const { VirtualWebGLRenderingContext } = await loadWebGl();

	const glA = new VirtualWebGLRenderingContext({ width: 32, height: 32 });
	setupQuadStrip(glA);
	const fanVerts = new Float32Array([
		0, 0, -0.5, -0.5, 0.5, -0.5, 0.5, 0.5, -0.5, 0.5, -0.5, -0.5,
	]);
	glA.bufferData(glA.ARRAY_BUFFER, fanVerts, glA.STATIC_DRAW);
	glA.clearColor(0, 0, 0, 1);
	glA.clear(glA.COLOR_BUFFER_BIT);
	glA.drawArrays(glA.TRIANGLE_FAN, 0, 6);
	const pxA = new Uint8Array(32 * 32 * 4);
	glA.readPixels(0, 0, 32, 32, glA.RGBA, glA.UNSIGNED_BYTE, pxA);

	const center = (16 * 32 + 16) * 4;
	assert.deepEqual([...pxA.subarray(center, center + 4)], [255, 255, 255, 255]);
	assert.deepEqual([...pxA.subarray(0, 4)], [0, 0, 0, 255]);

	const glB = new VirtualWebGLRenderingContext({ width: 32, height: 32 });
	setupQuadStrip(glB);
	glB.bufferData(glB.ARRAY_BUFFER, fanVerts, glB.STATIC_DRAW);
	const ebo = glB.createBuffer();
	glB.bindBuffer(glB.ELEMENT_ARRAY_BUFFER, ebo);
	glB.bufferData(
		glB.ELEMENT_ARRAY_BUFFER,
		new Uint16Array([0, 1, 2, 3, 4, 5]),
		glB.STATIC_DRAW,
	);
	glB.clearColor(0, 0, 0, 1);
	glB.clear(glB.COLOR_BUFFER_BIT);
	glB.drawElements(glB.TRIANGLE_FAN, 6, glB.UNSIGNED_SHORT, 0);
	const pxB = new Uint8Array(32 * 32 * 4);
	glB.readPixels(0, 0, 32, 32, glB.RGBA, glB.UNSIGNED_BYTE, pxB);

	assert.deepEqual(pxB, pxA);
});
