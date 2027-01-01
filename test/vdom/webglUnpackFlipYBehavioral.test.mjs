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
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test('UNPACK_FLIP_Y_WEBGL flips rows in texImage2D and texSubImage2D', async () => {
	const { VirtualWebGL2RenderingContext } = await loadWebGl();
	const canvas = { width: 2, height: 2 };
	const gl = new VirtualWebGL2RenderingContext(canvas);
	const tex = gl.createTexture();
	gl.bindTexture(gl.TEXTURE_2D, tex);

	// 2x2 RGBA: row 0 red, row 1 blue.
	const src = new Uint8Array([
		255, 0, 0, 255, 255, 0, 0, 255, 0, 0, 255, 255, 0, 0, 255, 255,
	]);

	// Disabled (default): row 0 stays red, row 1 stays blue.
	gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
	gl.texImage2D(
		gl.TEXTURE_2D,
		0,
		gl.RGBA,
		2,
		2,
		0,
		gl.RGBA,
		gl.UNSIGNED_BYTE,
		src,
	);
	const fb = gl.createFramebuffer();
	gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
	gl.framebufferTexture2D(
		gl.FRAMEBUFFER,
		gl.COLOR_ATTACHMENT0,
		gl.TEXTURE_2D,
		tex,
		0,
	);
	const outUnflipped = new Uint8Array(16);
	gl.readPixels(0, 0, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, outUnflipped);
	assert.deepEqual([...outUnflipped.slice(0, 4)], [255, 0, 0, 255]);
	assert.deepEqual([...outUnflipped.slice(8, 12)], [0, 0, 255, 255]);

	// Enabled: row 0 becomes blue, row 1 becomes red.
	gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
	gl.texImage2D(
		gl.TEXTURE_2D,
		0,
		gl.RGBA,
		2,
		2,
		0,
		gl.RGBA,
		gl.UNSIGNED_BYTE,
		src,
	);
	const outFlipped = new Uint8Array(16);
	gl.readPixels(0, 0, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, outFlipped);
	assert.deepEqual([...outFlipped.slice(0, 4)], [0, 0, 255, 255]);
	assert.deepEqual([...outFlipped.slice(8, 12)], [255, 0, 0, 255]);

	// texSubImage2D with flipY=true flips the sub-rect rows too.
	const sub = new Uint8Array([
		0, 255, 0, 255, 0, 255, 0, 255, 255, 255, 0, 255, 255, 255, 0, 255,
	]);
	gl.texSubImage2D(
		gl.TEXTURE_2D,
		0,
		0,
		0,
		2,
		2,
		gl.RGBA,
		gl.UNSIGNED_BYTE,
		sub,
	);
	const outSub = new Uint8Array(16);
	gl.readPixels(0, 0, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, outSub);
	assert.deepEqual([...outSub.slice(0, 4)], [255, 255, 0, 255]);
	assert.deepEqual([...outSub.slice(8, 12)], [0, 255, 0, 255]);
});
