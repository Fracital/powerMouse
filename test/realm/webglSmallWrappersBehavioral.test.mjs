import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualWebGLObject,
				VirtualWebGLActiveInfo,
				VirtualWebGLShaderPrecisionFormat,
				VirtualWebGLUniformLocation,
				VirtualWebGLProgram,
				VirtualWebGLVertexArrayObject,
				VirtualWebGLQuery,
				VirtualWebGLSampler,
				VirtualWebGLSync,
				VirtualWebGLTransformFeedback,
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

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const {
	VirtualWebGLObject,
	VirtualWebGLActiveInfo,
	VirtualWebGLShaderPrecisionFormat,
	VirtualWebGLUniformLocation,
	VirtualWebGLProgram,
	VirtualWebGLVertexArrayObject,
	VirtualWebGLQuery,
	VirtualWebGLSampler,
	VirtualWebGLSync,
	VirtualWebGLTransformFeedback,
} = mod;

describe('src/vdom/mdnWebGlSvg.ts WebGL metadata and object wrappers behavioral', () => {
	test('initializes ActiveInfo, ShaderPrecisionFormat, and UniformLocation fields', () => {
		const ctx = {};
		const program = new VirtualWebGLProgram(ctx, 1);
		assert.equal(program instanceof VirtualWebGLObject, true);

		const info = new VirtualWebGLActiveInfo('uColor', 1, 0x8b52);
		assert.equal(info.name, 'uColor');
		assert.equal(info.size, 1);
		assert.equal(info.type, 0x8b52);

		const fmt = new VirtualWebGLShaderPrecisionFormat(127, 127, 23);
		assert.equal(fmt.rangeMin, 127);
		assert.equal(fmt.rangeMax, 127);
		assert.equal(fmt.precision, 23);

		const loc = new VirtualWebGLUniformLocation(
			program,
			'uColor',
			0,
			0x8b52,
			1,
		);
		assert.equal(loc._program, program);
		assert.equal(loc._name, 'uColor');
		assert.equal(loc._index, 0);
	});

	test('initializes VAO slots, Query, Sampler defaults, Sync, and TransformFeedback', () => {
		const ctx = {};
		const vao = new VirtualWebGLVertexArrayObject(ctx, 2, 4);
		assert.equal(vao._attribs.length, 4);
		assert.equal(vao._attribs[0].enabled, false);
		assert.equal(vao._attribs[0].size, 4);
		assert.equal(vao._elementArrayBuffer, null);

		const query = new VirtualWebGLQuery(ctx, 3);
		assert.equal(query._active, false);
		assert.equal(query._available, true);

		const sampler = new VirtualWebGLSampler(ctx, 4);
		assert.equal(sampler._params.size, 9);

		const sync = new VirtualWebGLSync(ctx, 5, 0x9117, 0);
		assert.equal(sync._condition, 0x9117);
		assert.equal(sync._flags, 0);
		assert.equal(sync._status, 0x9119);

		const tf = new VirtualWebGLTransformFeedback(ctx, 6);
		assert.equal(tf._active, false);
		assert.equal(tf._paused, false);
	});
});
