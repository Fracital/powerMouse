import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualWebGLRenderingContext,
					VirtualWebGL2RenderingContext,
				} from './src/vdom/mdnWebGlSvg.ts';
				export {
					webGL2OffsetView,
					isWebGLContextOf,
					unwrapWebGLTexSource,
				} from './src/vdom/WorkerGraphicsMediaApis.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/vdom/WorkerGraphicsMediaApis.ts WebGL helpers behavioral', () => {
	test('webGL2OffsetView slices TypedArrays and DataViews with clamped non-negative offsets', async () => {
		const { webGL2OffsetView } = await loadModules();

		const f32 = new Float32Array([10, 20, 30, 40, 50]);
		assert.deepEqual([...webGL2OffsetView(f32, 2, 2)], [30, 40]);
		assert.deepEqual([...webGL2OffsetView(f32, 3, 0)], [40, 50]);
		assert.deepEqual([...webGL2OffsetView(f32, -5, 2)], [10, 20]);
		assert.deepEqual([...webGL2OffsetView(f32, NaN, 2)], [10, 20]);
		assert.deepEqual([...webGL2OffsetView(f32, 99, 2)], []);

		const dv = new DataView(new Uint8Array([1, 2, 3, 4, 5]).buffer);
		const sliced = webGL2OffsetView(dv, 1, 3);
		assert.equal(sliced instanceof DataView, true);
		assert.equal(sliced.byteLength, 3);
		assert.equal(sliced.getUint8(0), 2);
		assert.equal(sliced.getUint8(2), 4);
		assert.equal(webGL2OffsetView(dv, 2, 99).byteLength, 3);
	});

	test('isWebGLContextOf distinguishes WebGL1 from WebGL2 and unwrapWebGLTexSource passes plain values through', async () => {
		const {
			VirtualWebGLRenderingContext,
			VirtualWebGL2RenderingContext,
			isWebGLContextOf,
			unwrapWebGLTexSource,
		} = await loadModules();

		const gl1 = new VirtualWebGLRenderingContext(null, 64, 64);
		const gl2 = new VirtualWebGL2RenderingContext(null, 64, 64);

		assert.equal(isWebGLContextOf(gl1, 1), true);
		assert.equal(isWebGLContextOf(gl1, 2), false);
		assert.equal(isWebGLContextOf(gl2, 2), true);
		assert.equal(isWebGLContextOf(gl2, 1), false);
		assert.equal(isWebGLContextOf(null, 1), false);
		assert.equal(isWebGLContextOf({}, 2), false);

		const plain = { custom: true };
		assert.equal(unwrapWebGLTexSource(plain), plain);
		assert.equal(unwrapWebGLTexSource(null), null);
	});
});
