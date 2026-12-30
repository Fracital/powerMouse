import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebGl() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/mdnWebGlSvg.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('WebGL2 bindBufferBase/Range, uniformBlockBinding, and tex/samplerParameterf reject invalid values', async () => {
	const mod = await loadWebGl();
	const gl = new mod.VirtualWebGL2RenderingContext({ width: 16, height: 16 });
	const buf = gl.createBuffer();
	const tex = gl.createTexture();
	const sampler = gl.createSampler();
	const prog = gl.createProgram();

	for (const bad of [NaN, Infinity, -1, 1.5]) {
		gl.bindBufferBase(gl.UNIFORM_BUFFER, bad, buf);
		assert.equal(gl.getError(), gl.INVALID_VALUE, `bindBufferBase(${bad})`);
	}

	gl.bindBufferRange(gl.UNIFORM_BUFFER, 0, buf, 1.5, 16);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.bindBufferRange(gl.UNIFORM_BUFFER, 0, buf, 0, NaN);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.bindBufferRange(gl.UNIFORM_BUFFER, Infinity, buf, 0, 16);
	assert.equal(gl.getError(), gl.INVALID_VALUE);

	gl.uniformBlockBinding(prog, -1, 0);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.uniformBlockBinding(prog, 0, 1.5);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.uniformBlockBinding(prog, NaN, 0);
	assert.equal(gl.getError(), gl.INVALID_VALUE);

	gl.bindTexture(gl.TEXTURE_2D, tex);
	gl.texParameterf(gl.TEXTURE_2D, gl.TEXTURE_MIN_LOD, NaN);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.texParameterf(gl.TEXTURE_2D, gl.TEXTURE_MAX_LOD, Infinity);
	assert.equal(gl.getError(), gl.INVALID_VALUE);

	gl.samplerParameterf(sampler, gl.TEXTURE_MIN_LOD, NaN);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
	gl.samplerParameterf(sampler, gl.TEXTURE_MAX_LOD, -Infinity);
	assert.equal(gl.getError(), gl.INVALID_VALUE);
});
