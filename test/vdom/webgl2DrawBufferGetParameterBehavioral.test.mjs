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

test('WebGL2 getParameter returns active DRAW_BUFFER0..DRAW_BUFFER15 enums', async () => {
	const { VirtualWebGL2RenderingContext } = await loadWebGl();
	const gl = new VirtualWebGL2RenderingContext({ width: 8, height: 8 });

	// Default framebuffer reports BACK at slot 0 and NONE elsewhere.
	assert.equal(gl.DRAW_BUFFER1, 0x8826);
	assert.equal(gl.DRAW_BUFFER15, 0x8834);
	assert.equal(gl.getParameter(gl.DRAW_BUFFER0), gl.BACK);
	assert.equal(gl.getParameter(gl.DRAW_BUFFER1), gl.NONE);

	// Bound framebuffer reflects drawBuffers() settings and NONE for unset slots.
	const fb = gl.createFramebuffer();
	gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
	assert.equal(gl.getParameter(gl.DRAW_BUFFER0), gl.COLOR_ATTACHMENT0);
	assert.equal(gl.getParameter(gl.DRAW_BUFFER1), gl.NONE);

	gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
	assert.equal(gl.getParameter(gl.DRAW_BUFFER0), gl.COLOR_ATTACHMENT0);
	assert.equal(gl.getParameter(gl.DRAW_BUFFER1), gl.COLOR_ATTACHMENT1);
	assert.equal(gl.getParameter(gl.DRAW_BUFFER2), gl.NONE);

	gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.NONE, gl.COLOR_ATTACHMENT2]);
	assert.equal(gl.getParameter(gl.DRAW_BUFFER0), gl.COLOR_ATTACHMENT0);
	assert.equal(gl.getParameter(gl.DRAW_BUFFER1), gl.NONE);
	assert.equal(gl.getParameter(gl.DRAW_BUFFER2), gl.COLOR_ATTACHMENT2);
});
