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

test('WebGL2 storage and compressedTexImage3D methods require integer bounds', async () => {
	const mod = await loadWebGl();
	const gl = new mod.VirtualWebGL2RenderingContext({ width: 16, height: 16 });

	const rb = gl.createRenderbuffer();
	gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
	gl.renderbufferStorageMultisample(gl.RENDERBUFFER, 1.5, gl.RGBA8, 8, 8);
	assert.equal(gl.getError(), gl.INVALID_VALUE);

	const tex2d = gl.createTexture();
	gl.bindTexture(gl.TEXTURE_2D, tex2d);
	gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 1.5, 4);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.texStorage2D(gl.TEXTURE_2D, 1.5, gl.RGBA8, 4, 4);
	assert.equal(gl.getError(), gl.INVALID_VALUE);

	const tex3d = gl.createTexture();
	gl.bindTexture(gl.TEXTURE_3D, tex3d);
	gl.texStorage3D(gl.TEXTURE_3D, 1, gl.RGBA8, 4, 1.5, 2);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.texStorage3D(gl.TEXTURE_3D, 1, gl.RGBA8, 4, 4, 1.5);
	assert.equal(gl.getError(), gl.INVALID_VALUE);

	const buf = new Uint8Array(16);
	for (const bad of [-1, NaN, Infinity, 1.5]) {
		gl.compressedTexImage3D(gl.TEXTURE_3D, 0, gl.RGBA, 4, 4, bad, 0, buf);
		assert.equal(gl.getError(), gl.INVALID_VALUE, `depth=${bad}`);
	}
	gl.compressedTexImage3D(gl.TEXTURE_3D, 0.5, gl.RGBA, 4, 4, 2, 0, buf);
	assert.equal(gl.getError(), gl.INVALID_VALUE, 'fractional level');
});
