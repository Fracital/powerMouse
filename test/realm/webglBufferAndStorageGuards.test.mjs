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

test('bufferSubData, renderbufferStorageMultisample, and texStorage2D reject invalid args with INVALID_VALUE', async () => {
	const mod = await loadWebGl();
	const canvas = new mod.VirtualHTMLCanvasElement();
	canvas.width = 4;
	canvas.height = 4;
	const gl = new mod.VirtualWebGL2RenderingContext(canvas);

	const buf = gl.createBuffer();
	gl.bindBuffer(gl.ARRAY_BUFFER, buf);
	gl.bufferData(gl.ARRAY_BUFFER, 16, gl.STATIC_DRAW);
	const src = new Float32Array([1, 2, 3, 4]);
	for (const [off, len] of [
		[-1, 0],
		[NaN, 0],
		[Infinity, 0],
		[0, -1],
		[0, 10],
		[3, 2],
	]) {
		gl.bufferSubData(gl.ARRAY_BUFFER, 0, src, off, len);
		assert.equal(gl.getError(), gl.INVALID_VALUE, `off=${off},len=${len}`);
	}

	const rb = gl.createRenderbuffer();
	gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
	for (const bad of [NaN, Infinity, -1, 1.5]) {
		gl.renderbufferStorageMultisample(gl.RENDERBUFFER, bad, gl.RGBA8, 4, 4);
		assert.equal(gl.getError(), gl.INVALID_VALUE, `samples=${bad}`);
	}

	const tex = gl.createTexture();
	gl.bindTexture(gl.TEXTURE_2D, tex);
	for (const bad of [NaN, Infinity, 1.5, 0, -1]) {
		gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, bad, 4);
		assert.equal(gl.getError(), gl.INVALID_VALUE, `width=${bad}`);
	}

	gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 4, 4);
	assert.equal(gl.getError(), gl.NO_ERROR);
});
