import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualWebGLBuffer,
					VirtualWebGLTexture,
					VirtualWebGLFramebuffer,
					VirtualWebGLShader,
					VirtualWebGLProgram,
					GL_CONSTANTS,
				} from './src/vdom/mdnWebGlSvg.ts';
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

test('WebGL object wrappers initialize and track deleted state accurately', async () => {
	const {
		VirtualWebGLBuffer,
		VirtualWebGLTexture,
		VirtualWebGLFramebuffer,
		VirtualWebGLShader,
		VirtualWebGLProgram,
		GL_CONSTANTS,
	} = await loadModules();

	const buf = new VirtualWebGLBuffer(null, 1);
	assert.equal(buf._deleted, false);
	buf._deleted = true;
	assert.equal(buf._deleted, true);

	const tex = new VirtualWebGLTexture(null, 2);
	assert.equal(tex._deleted, false);

	const fbo = new VirtualWebGLFramebuffer(null, 3);
	assert.equal(fbo._deleted, false);

	const sh = new VirtualWebGLShader(null, 4, GL_CONSTANTS.VERTEX_SHADER);
	assert.equal(sh._type, GL_CONSTANTS.VERTEX_SHADER);

	const prog = new VirtualWebGLProgram(null, 5);
	assert.equal(prog._deleted, false);
});
