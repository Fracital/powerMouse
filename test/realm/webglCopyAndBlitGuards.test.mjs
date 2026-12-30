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

test('copyBufferSubData and blitFramebuffer reject NaN/Infinity/non-integer args with INVALID_VALUE', async () => {
	const mod = await loadWebGl();
	const canvas = new mod.VirtualHTMLCanvasElement();
	canvas.width = 4;
	canvas.height = 4;
	const gl = new mod.VirtualWebGL2RenderingContext(canvas);

	const src = gl.createBuffer();
	const dst = gl.createBuffer();
	gl.bindBuffer(gl.COPY_READ_BUFFER, src);
	gl.bufferData(gl.COPY_READ_BUFFER, 16, gl.STATIC_DRAW);
	gl.bindBuffer(gl.COPY_WRITE_BUFFER, dst);
	gl.bufferData(gl.COPY_WRITE_BUFFER, 16, gl.STATIC_DRAW);
	for (const [ro, wo, sz] of [
		[NaN, 0, 4],
		[0, NaN, 4],
		[0, 0, NaN],
		[0, Infinity, 4],
		[1.5, 0, 4],
	]) {
		gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, ro, wo, sz);
		assert.equal(gl.getError(), gl.INVALID_VALUE, `ro=${ro},wo=${wo},sz=${sz}`);
	}

	gl.blitFramebuffer(
		0,
		0,
		4,
		4,
		0,
		0,
		Infinity,
		4,
		gl.COLOR_BUFFER_BIT,
		gl.NEAREST,
	);
	assert.equal(gl.getError(), gl.INVALID_VALUE);

	gl.blitFramebuffer(0, 0, NaN, 4, 0, 0, 4, 4, gl.COLOR_BUFFER_BIT, gl.NEAREST);
	assert.equal(gl.getError(), gl.INVALID_VALUE);

	gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, 0, 0, 4);
	assert.equal(gl.getError(), gl.NO_ERROR);
});
