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

test('VirtualWebGL2RenderingContext.texImage3D rejects NaN, Infinity, float, and negative dims with INVALID_VALUE', async () => {
	const mod = await loadWebGl();
	const canvas = new mod.VirtualHTMLCanvasElement();
	canvas.width = 4;
	canvas.height = 4;
	const gl = new mod.VirtualWebGL2RenderingContext(canvas);
	const tex = gl.createTexture();
	gl.bindTexture(gl.TEXTURE_3D, tex);

	for (const bad of [NaN, Infinity, -Infinity, 1.5, -1]) {
		gl.texImage3D(
			gl.TEXTURE_3D,
			0,
			gl.RGBA,
			bad,
			1,
			1,
			0,
			gl.RGBA,
			gl.UNSIGNED_BYTE,
			null,
		);
		assert.equal(gl.getError(), gl.INVALID_VALUE, `width=${bad}`);
	}

	gl.texImage3D(
		gl.TEXTURE_3D,
		0,
		gl.RGBA,
		1,
		1,
		1,
		0,
		gl.RGBA,
		gl.UNSIGNED_BYTE,
		null,
	);
	assert.equal(gl.getError(), gl.NO_ERROR);
});
