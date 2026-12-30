import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let webglMod;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-glsl-proto-guards-'));
	const out = join(tempDir, 'mdnWebGlSvg.mjs');
	await esbuild.build({
		entryPoints: [resolve('src/vdom/mdnWebGlSvg.ts')],
		outfile: out,
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		target: 'es2022',
	});
	webglMod = await import(pathToFileURL(out).href);
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('VirtualWebGLRenderingContext ignores Object.prototype keys as GLSL types', () => {
	const gl = new webglMod.VirtualWebGLRenderingContext({
		width: 64,
		height: 64,
	});
	const vs = gl.createShader(gl.VERTEX_SHADER);
	gl.shaderSource(
		vs,
		[
			'attribute constructor badAttr;',
			'attribute toString badAttr2;',
			'attribute vec3 goodAttr;',
			'uniform valueOf badUniform;',
			'uniform hasOwnProperty badUniform2;',
			'uniform float goodUniform;',
			'void main() { gl_Position = vec4(goodAttr, goodUniform); }',
		].join('\n'),
	);
	gl.compileShader(vs);
	assert.equal(gl.getShaderParameter(vs, gl.COMPILE_STATUS), true);

	const fs = gl.createShader(gl.FRAGMENT_SHADER);
	gl.shaderSource(fs, 'void main() { gl_FragColor = vec4(1.0); }');
	gl.compileShader(fs);
	assert.equal(gl.getShaderParameter(fs, gl.COMPILE_STATUS), true);

	const prog = gl.createProgram();
	gl.attachShader(prog, vs);
	gl.attachShader(prog, fs);
	gl.linkProgram(prog);
	assert.equal(gl.getProgramParameter(prog, gl.LINK_STATUS), true);

	const attrCount = gl.getProgramParameter(prog, gl.ACTIVE_ATTRIBUTES);
	const attrNames = [];
	for (let i = 0; i < attrCount; i++) {
		attrNames.push(gl.getActiveAttrib(prog, i)?.name);
	}
	assert.deepEqual(attrNames, ['goodAttr']);

	const uniCount = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
	const uniNames = [];
	for (let i = 0; i < uniCount; i++) {
		uniNames.push(gl.getActiveUniform(prog, i)?.name);
	}
	assert.deepEqual(uniNames, ['goodUniform']);
});
