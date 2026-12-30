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

test('WebGL copyTexImage2D, copyTexSubImage2D, and compressedTexImage2D reject invalid dimensions/levels', async () => {
	const { VirtualWebGLRenderingContext } = await loadModule();
	const gl = new VirtualWebGLRenderingContext({ width: 16, height: 16 });
	const tex = gl.createTexture();
	gl.bindTexture(gl.TEXTURE_2D, tex);

	gl.copyTexImage2D(
		gl.TEXTURE_2D,
		0,
		gl.RGBA,
		0,
		0,
		Number.POSITIVE_INFINITY,
		4,
		0,
	);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.copyTexImage2D(gl.TEXTURE_2D, -1, gl.RGBA, 0, 0, 4, 4, 0);
	assert.equal(gl.getError(), gl.INVALID_VALUE);

	gl.copyTexSubImage2D(
		gl.TEXTURE_2D,
		0,
		0,
		0,
		0,
		0,
		Number.POSITIVE_INFINITY,
		4,
	);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, -1, 0, 0, 0, 4, 4);
	assert.equal(gl.getError(), gl.INVALID_VALUE);

	gl.compressedTexImage2D(
		gl.TEXTURE_2D,
		0,
		gl.RGBA,
		Number.NaN,
		4,
		0,
		new Uint8Array(16),
	);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.compressedTexImage2D(
		gl.TEXTURE_2D,
		0,
		gl.RGBA,
		-1,
		4,
		0,
		new Uint8Array(16),
	);
	assert.equal(gl.getError(), gl.INVALID_VALUE);

	// Valid copyTexImage2D succeeds cleanly.
	gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 0, 0, 4, 4, 0);
	assert.equal(gl.getError(), gl.NO_ERROR);
});
