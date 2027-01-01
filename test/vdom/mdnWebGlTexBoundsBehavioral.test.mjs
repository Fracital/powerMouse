import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebGl() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualWebGLRenderingContext } from './src/vdom/mdnWebGlSvg';
				export { VirtualDocument } from './src/vdom/VirtualDOM';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('texImage2D and texSubImage2D reject negative and out-of-bounds dimensions with INVALID_VALUE', async () => {
	const { VirtualWebGLRenderingContext, VirtualDocument } = await loadWebGl();
	const doc = new VirtualDocument();
	const canvas = doc.createElement('canvas');
	const gl = new VirtualWebGLRenderingContext(canvas);
	const tex = gl.createTexture();
	gl.bindTexture(gl.TEXTURE_2D, tex);

	// Negative texImage2D dimensions
	gl.texImage2D(
		gl.TEXTURE_2D,
		0,
		gl.RGBA,
		-4,
		4,
		0,
		gl.RGBA,
		gl.UNSIGNED_BYTE,
		null,
	);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.texImage2D(
		gl.TEXTURE_2D,
		0,
		gl.RGBA,
		4,
		-4,
		0,
		gl.RGBA,
		gl.UNSIGNED_BYTE,
		null,
	);
	assert.equal(gl.getError(), gl.INVALID_VALUE);

	// Valid 4x4 texture allocation
	gl.texImage2D(
		gl.TEXTURE_2D,
		0,
		gl.RGBA,
		4,
		4,
		0,
		gl.RGBA,
		gl.UNSIGNED_BYTE,
		null,
	);
	assert.equal(gl.getError(), gl.NO_ERROR);

	const px2x1 = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]);

	// Negative offsets and out-of-bounds rects
	for (const [x, y, w, h] of [
		[-1, 0, 2, 1],
		[0, -1, 2, 1],
		[3, 0, 2, 1],
		[0, 4, 1, 1],
		[0, 0, 5, 1],
		[0, 0, -1, 1],
		[0, 0, 1, -1],
	]) {
		gl.texSubImage2D(
			gl.TEXTURE_2D,
			0,
			x,
			y,
			w,
			h,
			gl.RGBA,
			gl.UNSIGNED_BYTE,
			px2x1,
		);
		assert.equal(
			gl.getError(),
			gl.INVALID_VALUE,
			`expected INVALID_VALUE for (${x},${y},${w},${h})`,
		);
	}

	// Valid in-bounds update
	gl.texSubImage2D(
		gl.TEXTURE_2D,
		0,
		2,
		3,
		2,
		1,
		gl.RGBA,
		gl.UNSIGNED_BYTE,
		px2x1,
	);
	assert.equal(gl.getError(), gl.NO_ERROR);

	const fb = gl.createFramebuffer();
	gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
	gl.framebufferTexture2D(
		gl.FRAMEBUFFER,
		gl.COLOR_ATTACHMENT0,
		gl.TEXTURE_2D,
		tex,
		0,
	);
	const out = new Uint8Array(4);
	gl.readPixels(2, 3, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, out);
	assert.deepEqual(Array.from(out), [255, 0, 0, 255]);
	gl.readPixels(3, 3, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, out);
	assert.deepEqual(Array.from(out), [0, 255, 0, 255]);
});
