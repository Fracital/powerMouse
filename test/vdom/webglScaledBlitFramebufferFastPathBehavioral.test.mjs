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

test('WebGL scaled blitFramebuffer preserves scaling, flipping, and clipping parity', async () => {
	const { VirtualWebGL2RenderingContext } = await loadWebGl();
	const gl = new VirtualWebGL2RenderingContext({ width: 8, height: 8 });

	const tex = gl.createTexture();
	gl.bindTexture(gl.TEXTURE_2D, tex);
	// 2x2 RGBA quadrant texture: TL=red, TR=green, BL=blue, BR=white.
	gl.texImage2D(
		gl.TEXTURE_2D,
		0,
		gl.RGBA,
		2,
		2,
		0,
		gl.RGBA,
		gl.UNSIGNED_BYTE,
		new Uint8Array([
			255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255,
		]),
	);
	const fb = gl.createFramebuffer();
	gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb);
	gl.framebufferTexture2D(
		gl.READ_FRAMEBUFFER,
		gl.COLOR_ATTACHMENT0,
		gl.TEXTURE_2D,
		tex,
		0,
	);
	gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);

	// 2x2 -> 4x4 scaled cross-surface blit.
	gl.blitFramebuffer(0, 0, 2, 2, 0, 0, 4, 4, gl.COLOR_BUFFER_BIT, gl.NEAREST);
	gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
	const px = new Uint8Array(4);
	gl.readPixels(1, 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
	assert.deepEqual([...px], [255, 0, 0, 255]);
	gl.readPixels(3, 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
	assert.deepEqual([...px], [0, 255, 0, 255]);
	gl.readPixels(1, 3, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
	assert.deepEqual([...px], [0, 0, 255, 255]);
	gl.readPixels(3, 3, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
	assert.deepEqual([...px], [255, 255, 255, 255]);

	// Horizontally flipped scaled blit into [4..8) (dx=7..5 written, dx=8 clipped).
	gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb);
	gl.blitFramebuffer(0, 0, 2, 2, 8, 0, 4, 4, gl.COLOR_BUFFER_BIT, gl.NEAREST);
	gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
	gl.readPixels(5, 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
	assert.deepEqual([...px], [0, 255, 0, 255]);
	gl.readPixels(7, 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
	assert.deepEqual([...px], [255, 0, 0, 255]);
});
