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

test('WebGL vertex attrib and active query methods reject non-integer indices', async () => {
	const mod = await loadWebGl();
	const canvas = new mod.VirtualHTMLCanvasElement();
	canvas.width = 4;
	canvas.height = 4;
	const gl = new mod.VirtualWebGL2RenderingContext(canvas);
	const program = gl.createProgram();

	for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 1.5, -1]) {
		assert.equal(gl.getActiveAttrib(program, bad), null);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
		assert.equal(gl.getActiveUniform(program, bad), null);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
		gl.disableVertexAttribArray(bad);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
		gl.vertexAttrib1f(bad, 1);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
		gl.vertexAttrib2f(bad, 1, 2);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
		gl.vertexAttrib3f(bad, 1, 2, 3);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
		gl.vertexAttrib4f(bad, 1, 2, 3, 4);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
		assert.equal(gl.getVertexAttrib(bad, gl.VERTEX_ATTRIB_ARRAY_ENABLED), null);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
	}
});
