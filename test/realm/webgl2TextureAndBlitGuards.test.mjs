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
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('WebGL2 texImage3D, framebufferTexture2D, and blitFramebuffer reject non-finite and invalid values with GL_INVALID_VALUE', async () => {
	const mod = await loadWebGl();
	const gl = new mod.VirtualWebGL2RenderingContext({ width: 16, height: 16 });

	const tex = gl.createTexture();
	gl.bindTexture(gl.TEXTURE_3D, tex);
	for (const bad of [NaN, Infinity, -1, 1.5]) {
		gl.texImage3D(
			gl.TEXTURE_3D,
			0,
			gl.RGBA,
			bad,
			2,
			2,
			0,
			gl.RGBA,
			gl.UNSIGNED_BYTE,
			null,
		);
		assert.equal(gl.getError(), gl.INVALID_VALUE, `width=${bad}`);
	}
	gl.texImage3D(
		gl.TEXTURE_3D,
		1.5,
		gl.RGBA,
		2,
		2,
		2,
		0,
		gl.RGBA,
		gl.UNSIGNED_BYTE,
		null,
	);
	assert.equal(gl.getError(), gl.INVALID_VALUE, 'fractional level');

	const fb = gl.createFramebuffer();
	gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
	for (const badLevel of [NaN, Infinity, -1, 0.5]) {
		gl.framebufferTexture2D(
			gl.FRAMEBUFFER,
			gl.COLOR_ATTACHMENT0,
			gl.TEXTURE_2D,
			tex,
			badLevel,
		);
		assert.equal(gl.getError(), gl.INVALID_VALUE, `fb level=${badLevel}`);
	}

	gl.blitFramebuffer(
		0,
		0,
		16,
		16,
		0,
		0,
		Infinity,
		16,
		gl.COLOR_BUFFER_BIT,
		gl.NEAREST,
	);
	assert.equal(gl.getError(), gl.INVALID_VALUE, 'blit Infinity dstX1');
	gl.blitFramebuffer(
		0,
		0,
		NaN,
		16,
		0,
		0,
		16,
		16,
		gl.COLOR_BUFFER_BIT,
		gl.NEAREST,
	);
	assert.equal(gl.getError(), gl.INVALID_VALUE, 'blit NaN srcX1');
});
