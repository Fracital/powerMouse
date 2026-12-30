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

test('clearStencil and polygonOffset normalize NaN and Infinity to 0', async () => {
	const mod = await loadWebGl();
	const canvas = new mod.VirtualHTMLCanvasElement();
	canvas.width = 4;
	canvas.height = 4;
	const gl = new mod.VirtualWebGL2RenderingContext(canvas);

	for (const bad of [NaN, Infinity, -Infinity]) {
		gl.clearStencil(bad);
		assert.equal(gl.getParameter(gl.STENCIL_CLEAR_VALUE), 0);

		gl.polygonOffset(bad, bad);
		assert.equal(gl.getParameter(gl.POLYGON_OFFSET_FACTOR), 0);
		assert.equal(gl.getParameter(gl.POLYGON_OFFSET_UNITS), 0);
	}

	gl.clearStencil(3.9);
	assert.equal(gl.getParameter(gl.STENCIL_CLEAR_VALUE), 3);
	gl.polygonOffset(1.5, -2.5);
	assert.equal(gl.getParameter(gl.POLYGON_OFFSET_FACTOR), 1.5);
	assert.equal(gl.getParameter(gl.POLYGON_OFFSET_UNITS), -2.5);
});
