import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebGl() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/mdnWebGlSvg.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('VirtualWebGLRenderingContext exposes capabilities, enable/disable flags, viewport, and error queue', async () => {
	const { VirtualWebGLRenderingContext, GL_CONSTANTS } = await loadWebGl();
	const gl = new VirtualWebGLRenderingContext({ width: 320, height: 240 });

	assert.equal(gl.drawingBufferWidth, 320);
	assert.equal(gl.drawingBufferHeight, 240);
	assert.equal(gl.getError(), GL_CONSTANTS.NO_ERROR);
	assert.ok(gl.getParameter(GL_CONSTANTS.MAX_TEXTURE_SIZE) >= 1024);

	assert.equal(gl.isEnabled(GL_CONSTANTS.DEPTH_TEST), false);
	gl.enable(GL_CONSTANTS.DEPTH_TEST);
	assert.equal(gl.isEnabled(GL_CONSTANTS.DEPTH_TEST), true);
	gl.disable(GL_CONSTANTS.DEPTH_TEST);
	assert.equal(gl.isEnabled(GL_CONSTANTS.DEPTH_TEST), false);

	gl.viewport(10, 20, 100, 80);
	assert.deepEqual(
		[...gl.getParameter(GL_CONSTANTS.VIEWPORT)],
		[10, 20, 100, 80],
	);
	gl.scissor(1, 2, 30, 40);
	assert.deepEqual(
		[...gl.getParameter(GL_CONSTANTS.SCISSOR_BOX)],
		[1, 2, 30, 40],
	);

	gl.clearColor(0.25, 0.5, 0.75, 1);
	const cc = gl.getParameter(GL_CONSTANTS.COLOR_CLEAR_VALUE);
	assert.equal(cc.length, 4);
	assert.ok(Math.abs(cc[0] - 0.25) < 1e-6);
	assert.ok(Math.abs(cc[1] - 0.5) < 1e-6);
	assert.ok(Math.abs(cc[2] - 0.75) < 1e-6);
	assert.ok(Math.abs(cc[3] - 1) < 1e-6);
});

test('VirtualWebGLRenderingContext manages buffer lifecycle and bufferData storage', async () => {
	const { VirtualWebGLRenderingContext, GL_CONSTANTS } = await loadWebGl();
	const gl = new VirtualWebGLRenderingContext({ width: 64, height: 64 });

	const buf = gl.createBuffer();
	assert.equal(gl.isBuffer(buf), false);
	gl.bindBuffer(GL_CONSTANTS.ARRAY_BUFFER, buf);
	assert.equal(gl.isBuffer(buf), true);
	assert.equal(gl.getParameter(GL_CONSTANTS.ARRAY_BUFFER_BINDING), buf);

	const data = new Float32Array([1, 2, 3, 4]);
	gl.bufferData(GL_CONSTANTS.ARRAY_BUFFER, data, GL_CONSTANTS.STATIC_DRAW);
	assert.equal(
		gl.getBufferParameter(GL_CONSTANTS.ARRAY_BUFFER, GL_CONSTANTS.BUFFER_SIZE),
		16,
	);
	assert.equal(
		gl.getBufferParameter(GL_CONSTANTS.ARRAY_BUFFER, GL_CONSTANTS.BUFFER_USAGE),
		GL_CONSTANTS.STATIC_DRAW,
	);

	gl.deleteBuffer(buf);
	assert.equal(gl.isBuffer(buf), false);
	assert.equal(gl.getParameter(GL_CONSTANTS.ARRAY_BUFFER_BINDING), null);
});
