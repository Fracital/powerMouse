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

test('WebGL texSubImage2D and blitFramebuffer fast paths preserve clipping and overlap parity', async () => {
	const { VirtualWebGL2RenderingContext } = await loadWebGl();
	const gl = new VirtualWebGL2RenderingContext({ width: 8, height: 8 });

	// Create and populate texture via texSubImage2D (full + clipped + short buffer).
	const tex = gl.createTexture();
	gl.bindTexture(gl.TEXTURE_2D, tex);
	gl.texImage2D(
		gl.TEXTURE_2D,
		0,
		gl.RGBA,
		4,
		4,
		0,
		gl.RGBA,
		gl.UNSIGNED_BYTE,
		new Uint8Array(4 * 4 * 4),
	);
	const patch = new Uint8Array([
		10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 100, 110, 120, 255,
	]);
	// Clipped at right/bottom edge (starts at (3,3)).
	gl.texSubImage2D(
		gl.TEXTURE_2D,
		0,
		3,
		3,
		2,
		2,
		gl.RGBA,
		gl.UNSIGNED_BYTE,
		patch,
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
	const px = new Uint8Array(4);
	gl.readPixels(3, 3, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
	assert.deepEqual([...px], [10, 20, 30, 255]);

	// Short source buffer uses scalar fallback with alpha=255 default.
	gl.texSubImage2D(
		gl.TEXTURE_2D,
		0,
		0,
		0,
		1,
		1,
		gl.RGBA,
		gl.UNSIGNED_BYTE,
		new Uint8Array([11, 22]),
	);
	gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
	assert.deepEqual([...px], [11, 22, 0, 255]);

	// Same-surface overlapping 1:1 blit (downward shift: dstY0 > srcY0).
	gl.bindFramebuffer(gl.FRAMEBUFFER, null);
	gl.clearColor(0, 0, 0, 1);
	gl.clear(gl.COLOR_BUFFER_BIT);
	gl.enable(gl.SCISSOR_TEST);
	gl.scissor(0, 0, 4, 2);
	gl.clearColor(1, 0, 0, 1);
	gl.clear(gl.COLOR_BUFFER_BIT);
	gl.scissor(0, 2, 4, 2);
	gl.clearColor(0, 1, 0, 1);
	gl.clear(gl.COLOR_BUFFER_BIT);
	gl.disable(gl.SCISSOR_TEST);

	// Copy rows [0..4) to rows [1..5) overlapping self.
	gl.blitFramebuffer(0, 0, 4, 4, 0, 1, 4, 5, gl.COLOR_BUFFER_BIT, gl.NEAREST);
	gl.readPixels(0, 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
	assert.deepEqual([...px], [255, 0, 0, 255]);
	gl.readPixels(0, 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
	assert.deepEqual([...px], [255, 0, 0, 255]);
	gl.readPixels(0, 3, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
	assert.deepEqual([...px], [0, 255, 0, 255]);
	gl.readPixels(0, 4, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
	assert.deepEqual([...px], [0, 255, 0, 255]);

	// Cross-surface 1:1 blit from texture framebuffer to default framebuffer.
	gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb);
	gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
	gl.blitFramebuffer(0, 0, 4, 4, 4, 4, 8, 8, gl.COLOR_BUFFER_BIT, gl.NEAREST);
	gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
	gl.readPixels(7, 7, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
	assert.deepEqual([...px], [10, 20, 30, 255]);
	gl.readPixels(4, 4, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
	assert.deepEqual([...px], [11, 22, 0, 255]);
});
