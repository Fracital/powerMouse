import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

function loadWebPlatform() {
	const res = esbuild.buildSync({
		entryPoints: [path.join(ROOT, 'src/realm/mdnWebPlatform.ts')],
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

const api = loadWebPlatform();

test('mdnWebPlatform handles TextEncoder/TextDecoder, base64, and structuredClone', () => {
	const enc = new api.VirtualTextEncoder();
	const dec = new api.VirtualTextDecoder();
	const bytes = enc.encode('hi-🚀');
	assert.equal(dec.decode(bytes), 'hi-🚀');

	const dst = new Uint8Array(8);
	const written = enc.encodeInto('abc', dst);
	assert.equal(written.read, 3);
	assert.equal(written.written, 3);
	assert.equal(dec.decode(dst.subarray(0, 3)), 'abc');

	assert.equal(api.virtualBtoa('hello'), 'aGVsbG8=');
	assert.equal(api.virtualAtob('aGVsbG8='), 'hello');
	assert.throws(() => api.virtualBtoa('🚀'), api.VirtualDOMException);
	assert.throws(() => api.virtualAtob('!!!'), api.VirtualDOMException);

	const orig = { a: 1, m: new Map([['k', 'v']]) };
	orig.self = orig;
	const cloned = api.virtualStructuredClone(orig);
	assert.notEqual(cloned, orig);
	assert.equal(cloned.self, cloned);
	assert.equal(cloned.m.get('k'), 'v');
});

test('mdnWebPlatform handles URLSearchParams, Headers, and Blob', async () => {
	const params = new api.VirtualURLSearchParams('a=1&b=2&a=3');
	assert.deepEqual(params.getAll('a'), ['1', '3']);
	params.set('b', '20');
	params.append('c', 'x y');
	params.delete('a');
	assert.equal(params.toString(), 'b=20&c=x+y');

	const headers = new api.VirtualHeaders({ 'Content-Type': 'text/plain' });
	assert.equal(headers.get('content-type'), 'text/plain');
	headers.append('x-tag', 'one');
	headers.append('X-Tag', 'two');
	assert.equal(headers.get('x-tag'), 'one, two');
	headers.delete('content-type');
	assert.equal(headers.get('content-type'), null);

	const blob = new api.VirtualBlob(['hello ', 'world'], { type: 'text/plain' });
	assert.equal(blob.size, 11);
	assert.equal(blob.type, 'text/plain');
	assert.equal(await blob.text(), 'hello world');
	assert.equal(await blob.slice(6, 11).text(), 'world');
});
