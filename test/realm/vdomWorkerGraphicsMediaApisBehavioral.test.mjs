import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

function loadGraphicsMedia() {
	const res = esbuild.buildSync({
		entryPoints: [path.join(ROOT, 'src/vdom/WorkerGraphicsMediaApis.ts')],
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

const api = loadGraphicsMedia();

test('WorkerGraphicsMediaApis handles WebGL2 offset views and source unwrapping guards', () => {
	const src = new Float32Array([1, 2, 3, 4, 5]);
	const sliced = api.webGL2OffsetView(src, 2, 2);
	assert.deepEqual(Array.from(sliced), [3, 4]);
	assert.deepEqual(Array.from(api.webGL2OffsetView(src, 0)), [1, 2, 3, 4, 5]);
	assert.deepEqual(Array.from(api.webGL2OffsetView(src, 10)), []);

	assert.equal(api.isWebGLContextOf(null, 1), false);
	assert.equal(api.isWebGLContextOf({}, 2), false);

	const plain = { width: 4, height: 4 };
	assert.equal(api.unwrapWebGLTexSource(plain), plain);
});

test('WorkerGraphicsMediaApis registers MediaSource blob URLs and exposes SourceBufferList', () => {
	const ms = { readyState: 'closed' };
	const url = 'blob:https://example.test/ms-1';
	api.registerMediaSourceObjectUrl(ms, url);
	assert.equal(api.resolveMediaSourceByUrl(url), ms);
	assert.equal(
		api.resolveMediaSourceByUrl('blob:https://example.test/miss'),
		undefined,
	);

	const list = new api.VirtualSourceBufferList();
	assert.equal(list.length, 0);
	assert.equal(list[0], undefined);
});
