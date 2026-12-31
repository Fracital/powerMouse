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

test('VirtualWebGLRenderingContext manages textures, units, and parameters', async () => {
	const { VirtualWebGLRenderingContext, GL_CONSTANTS } = await loadWebGl();
	const gl = new VirtualWebGLRenderingContext({ width: 64, height: 64 });

	const tex = gl.createTexture();
	assert.equal(gl.isTexture(tex), false);
	gl.activeTexture(GL_CONSTANTS.TEXTURE1);
	assert.equal(
		gl.getParameter(GL_CONSTANTS.ACTIVE_TEXTURE),
		GL_CONSTANTS.TEXTURE1,
	);

	gl.bindTexture(GL_CONSTANTS.TEXTURE_2D, tex);
	assert.equal(gl.isTexture(tex), true);
	assert.equal(gl.getParameter(GL_CONSTANTS.TEXTURE_BINDING_2D), tex);

	gl.texParameteri(
		GL_CONSTANTS.TEXTURE_2D,
		GL_CONSTANTS.TEXTURE_MIN_FILTER,
		GL_CONSTANTS.LINEAR,
	);
	assert.equal(
		gl.getTexParameter(
			GL_CONSTANTS.TEXTURE_2D,
			GL_CONSTANTS.TEXTURE_MIN_FILTER,
		),
		GL_CONSTANTS.LINEAR,
	);

	const pixels = new Uint8Array(4 * 4 * 4).fill(255);
	gl.texImage2D(
		GL_CONSTANTS.TEXTURE_2D,
		0,
		GL_CONSTANTS.RGBA,
		4,
		4,
		0,
		GL_CONSTANTS.RGBA,
		GL_CONSTANTS.UNSIGNED_BYTE,
		pixels,
	);

	gl.deleteTexture(tex);
	assert.equal(gl.isTexture(tex), false);
	assert.equal(gl.getParameter(GL_CONSTANTS.TEXTURE_BINDING_2D), null);
});

test('VirtualWebGLRenderingContext manages framebuffers and completeness status', async () => {
	const { VirtualWebGLRenderingContext, GL_CONSTANTS } = await loadWebGl();
	const gl = new VirtualWebGLRenderingContext({ width: 64, height: 64 });

	const fb = gl.createFramebuffer();
	assert.equal(gl.isFramebuffer(fb), false);
	gl.bindFramebuffer(GL_CONSTANTS.FRAMEBUFFER, fb);
	assert.equal(gl.isFramebuffer(fb), true);
	assert.equal(gl.getParameter(GL_CONSTANTS.FRAMEBUFFER_BINDING), fb);

	const tex = gl.createTexture();
	gl.bindTexture(GL_CONSTANTS.TEXTURE_2D, tex);
	gl.texImage2D(
		GL_CONSTANTS.TEXTURE_2D,
		0,
		GL_CONSTANTS.RGBA,
		8,
		8,
		0,
		GL_CONSTANTS.RGBA,
		GL_CONSTANTS.UNSIGNED_BYTE,
		null,
	);
	gl.framebufferTexture2D(
		GL_CONSTANTS.FRAMEBUFFER,
		GL_CONSTANTS.COLOR_ATTACHMENT0,
		GL_CONSTANTS.TEXTURE_2D,
		tex,
		0,
	);
	assert.equal(
		gl.checkFramebufferStatus(GL_CONSTANTS.FRAMEBUFFER),
		GL_CONSTANTS.FRAMEBUFFER_COMPLETE,
	);

	gl.deleteFramebuffer(fb);
	assert.equal(gl.isFramebuffer(fb), false);
	assert.equal(gl.getParameter(GL_CONSTANTS.FRAMEBUFFER_BINDING), null);
});
