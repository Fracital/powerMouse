import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebGl() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualWebGLRenderingContext } from './src/vdom/mdnWebGlSvg';
				export { VirtualDocument } from './src/vdom/VirtualDOM';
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

test('VirtualWebGLRenderingContext.pixelStorei validates PACK_ALIGNMENT and UNPACK_ALIGNMENT', async () => {
	const { VirtualWebGLRenderingContext, VirtualDocument } = await loadWebGl();
	const doc = new VirtualDocument();
	const canvas = doc.createElement('canvas');
	const gl = new VirtualWebGLRenderingContext(canvas);

	for (const pname of [gl.PACK_ALIGNMENT, gl.UNPACK_ALIGNMENT]) {
		assert.equal(gl.getParameter(pname), 4);
		for (const valid of [1, 2, 4, 8]) {
			gl.pixelStorei(pname, valid);
			assert.equal(gl.getError(), gl.NO_ERROR);
			assert.equal(gl.getParameter(pname), valid);
		}
		for (const invalid of [0, 3, 5, 16, -1]) {
			gl.pixelStorei(pname, invalid);
			assert.equal(gl.getError(), gl.INVALID_VALUE);
			assert.equal(gl.getParameter(pname), 8);
		}
	}
});
