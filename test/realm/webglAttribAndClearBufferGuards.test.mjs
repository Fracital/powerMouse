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

test('enableVertexAttribArray and clearBuffer* reject NaN, Infinity, and negative offsets', async () => {
	const mod = await loadWebGl();
	const canvas = new mod.VirtualHTMLCanvasElement();
	canvas.width = 4;
	canvas.height = 4;
	const gl = new mod.VirtualWebGL2RenderingContext(canvas);

	for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 1.5, -1]) {
		gl.enableVertexAttribArray(bad);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
	}

	for (const badOffset of [Number.NaN, Number.POSITIVE_INFINITY, 1.5, -1]) {
		gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 1], badOffset);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
		gl.clearBufferiv(gl.STENCIL, 0, [1], badOffset);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
	}
});
