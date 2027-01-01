import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

function loadWebGlSvg() {
	const res = esbuild.buildSync({
		entryPoints: [path.join(ROOT, 'src/vdom/mdnWebGlSvg.ts')],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	const fn = new Function(
		'exports',
		'require',
		'module',
		res.outputFiles[0].text,
	);
	fn(mod.exports, require, mod);
	return mod.exports;
}

const api = loadWebGlSvg();

test('mdnWebGlSvg WebGL context creates buffers, compiles shaders, and links programs', () => {
	const gl = new api.VirtualWebGLRenderingContext({ width: 16, height: 16 });
	const buf = gl.createBuffer();
	assert.ok(buf instanceof api.VirtualWebGLBuffer);
	gl.bindBuffer(api.GL_CONSTANTS.ARRAY_BUFFER, buf);
	gl.bufferData(
		api.GL_CONSTANTS.ARRAY_BUFFER,
		new Float32Array([0, 0, 1, 1]),
		api.GL_CONSTANTS.STATIC_DRAW,
	);

	const vs = gl.createShader(api.GL_CONSTANTS.VERTEX_SHADER);
	gl.shaderSource(vs, 'void main() { gl_Position = vec4(0.0); }');
	gl.compileShader(vs);
	assert.equal(
		gl.getShaderParameter(vs, api.GL_CONSTANTS.COMPILE_STATUS),
		true,
	);

	const fs = gl.createShader(api.GL_CONSTANTS.FRAGMENT_SHADER);
	gl.shaderSource(fs, 'void main() { gl_FragColor = vec4(1.0); }');
	gl.compileShader(fs);
	assert.equal(
		gl.getShaderParameter(fs, api.GL_CONSTANTS.COMPILE_STATUS),
		true,
	);

	const prog = gl.createProgram();
	gl.attachShader(prog, vs);
	gl.attachShader(prog, fs);
	gl.linkProgram(prog);
	assert.equal(
		gl.getProgramParameter(prog, api.GL_CONSTANTS.LINK_STATUS),
		true,
	);
	assert.ok(api.GL2_CONSTANTS.READ_BUFFER > 0);
});

test('mdnWebGlSvg SVG value wrappers handle units, numbers, and animated strings', () => {
	const len = new api.VirtualSVGLength('12px');
	assert.equal(len.value, 12);
	assert.equal(len.valueAsString, '12px');
	len.newValueSpecifiedUnits(
		api.VirtualSVGLength.SVG_LENGTHTYPE_PERCENTAGE,
		50,
	);
	assert.equal(len.valueAsString, '50%');

	const num = new api.VirtualSVGNumber(3.5);
	assert.equal(num.value, 3.5);
	num.value = 7;
	assert.equal(num.value, 7);

	const str = new api.VirtualSVGAnimatedString('m 0 0');
	assert.equal(str.baseVal, 'm 0 0');
	assert.equal(str.animVal, 'm 0 0');
	str.baseVal = 'm 1 2';
	assert.equal(str.baseVal, 'm 1 2');
});
