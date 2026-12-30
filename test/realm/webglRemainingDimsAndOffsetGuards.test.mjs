import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebGl() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualHTMLCanvasElement } from './src/vdom/mdnCanvasGraphics.ts';
				export { VirtualWebGL2RenderingContext } from './src/vdom/mdnWebGlSvg.ts';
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

test('getBufferSubData, texStorage3D, and compressedTexImage2D/3D reject invalid args with INVALID_VALUE', async () => {
	const mod = await loadWebGl();
	const canvas = new mod.VirtualHTMLCanvasElement();
	canvas.width = 4;
	canvas.height = 4;
	const gl = new mod.VirtualWebGL2RenderingContext(canvas);

	const buf = gl.createBuffer();
	gl.bindBuffer(gl.ARRAY_BUFFER, buf);
	gl.bufferData(gl.ARRAY_BUFFER, 16, gl.STATIC_DRAW);
	const dst = new Float32Array(4);
	for (const [srcOff, dstOff, len] of [
		[NaN, 0, 0],
		[0, NaN, 0],
		[0, -1, 0],
		[0, 0, -1],
		[0, 0, Infinity],
	]) {
		gl.getBufferSubData(gl.ARRAY_BUFFER, srcOff, dst, dstOff, len);
		assert.equal(
			gl.getError(),
			gl.INVALID_VALUE,
			`srcOff=${srcOff},dstOff=${dstOff},len=${len}`,
		);
	}

	const tex = gl.createTexture();
	gl.bindTexture(gl.TEXTURE_3D, tex);
	for (const bad of [NaN, Infinity, 1.5, 0, -1]) {
		gl.texStorage3D(gl.TEXTURE_3D, 1, gl.RGBA8, 2, 2, bad);
		assert.equal(gl.getError(), gl.INVALID_VALUE, `texStorage3D depth=${bad}`);
	}

	const raw = new Uint8Array(16);
	gl.bindTexture(gl.TEXTURE_2D, tex);
	for (const bad of [NaN, Infinity, 1.5, -1]) {
		gl.compressedTexImage2D(gl.TEXTURE_2D, 0, gl.RGBA, bad, 2, 0, raw);
		assert.equal(gl.getError(), gl.INVALID_VALUE, `compressed2D w=${bad}`);
	}

	gl.bindTexture(gl.TEXTURE_3D, tex);
	for (const bad of [NaN, Infinity, 1.5, -1]) {
		gl.compressedTexImage3D(gl.TEXTURE_3D, 0, gl.RGBA, 2, 2, bad, 0, raw);
		assert.equal(gl.getError(), gl.INVALID_VALUE, `compressed3D d=${bad}`);
	}

	gl.compressedTexImage3D(gl.TEXTURE_3D, 0, gl.RGBA, 2, 2, 1, 0, raw);
	assert.equal(gl.getError(), gl.NO_ERROR);
});
