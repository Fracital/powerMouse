import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebGl() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/mdnWebGlSvg.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('VirtualWebGLRenderingContext compiles shaders, links programs, and tracks uniform locations', async () => {
	const { VirtualWebGLRenderingContext, GL_CONSTANTS } = await loadWebGl();
	const gl = new VirtualWebGLRenderingContext({ width: 64, height: 64 });

	const vs = gl.createShader(GL_CONSTANTS.VERTEX_SHADER);
	const fs = gl.createShader(GL_CONSTANTS.FRAGMENT_SHADER);
	assert.equal(gl.isShader(vs), true);
	assert.equal(gl.isShader(fs), true);

	const vsSrc = `
		attribute vec2 aPos;
		uniform mat4 uProj;
		void main() { gl_Position = uProj * vec4(aPos, 0.0, 1.0); }
	`;
	const fsSrc = `
		precision mediump float;
		uniform vec4 uColor;
		void main() { gl_FragColor = uColor; }
	`;
	gl.shaderSource(vs, vsSrc);
	gl.shaderSource(fs, fsSrc);
	gl.compileShader(vs);
	gl.compileShader(fs);
	assert.equal(gl.getShaderParameter(vs, GL_CONSTANTS.COMPILE_STATUS), true);
	assert.equal(gl.getShaderParameter(fs, GL_CONSTANTS.COMPILE_STATUS), true);
	assert.equal(gl.getShaderSource(vs), vsSrc);

	const program = gl.createProgram();
	assert.equal(gl.isProgram(program), true);
	gl.attachShader(program, vs);
	gl.attachShader(program, fs);
	gl.linkProgram(program);
	assert.equal(gl.getProgramParameter(program, GL_CONSTANTS.LINK_STATUS), true);
	gl.useProgram(program);
	assert.equal(gl.getParameter(GL_CONSTANTS.CURRENT_PROGRAM), program);

	assert.ok(gl.getAttribLocation(program, 'aPos') >= 0);
	assert.equal(gl.getAttribLocation(program, 'aMissing'), -1);
	assert.ok(gl.getUniformLocation(program, 'uColor'));
	assert.equal(gl.getUniformLocation(program, 'uMissing'), null);

	gl.deleteShader(vs);
	gl.deleteShader(fs);
	gl.deleteProgram(program);
	assert.equal(gl.isProgram(program), false);
});
