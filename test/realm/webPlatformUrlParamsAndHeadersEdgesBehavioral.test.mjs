import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/realm/mdnWebPlatform.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('VirtualURLSearchParams covers sequence validation, copy isolation, two-arg delete/has, UTF-16 sort, and forEach thisArg', async () => {
	const { VirtualURLSearchParams } = await loadWebPlatform();

	assert.throws(() => new VirtualURLSearchParams([['only-one']]), TypeError);
	assert.throws(() => new VirtualURLSearchParams([['a', 'b', 'c']]), TypeError);

	const src = new VirtualURLSearchParams('b=2&a=first&a=second&B=upper');
	const copy = new VirtualURLSearchParams(src);
	assert.equal(copy.size, 4);
	src.append('c', '3');
	assert.equal(src.size, 5);
	assert.equal(copy.size, 4);
	assert.equal(copy.get('c'), null);

	assert.equal(copy.has('a', 'first'), true);
	assert.equal(copy.has('a', 'missing'), false);
	copy.delete('a', 'first');
	assert.deepEqual(copy.getAll('a'), ['second']);
	assert.equal(copy.size, 3);

	copy.sort();
	assert.deepEqual(Array.from(copy.entries()), [
		['B', 'upper'],
		['a', 'second'],
		['b', '2'],
	]);

	const primitive = new VirtualURLSearchParams(123);
	assert.equal(primitive.get('123'), '');

	const ctx = { tag: 'ctx' };
	const seen = [];
	copy.forEach(function (v, k, parent) {
		seen.push([this.tag, k, v, parent === copy]);
	}, ctx);
	assert.deepEqual(seen, [
		['ctx', 'B', 'upper', true],
		['ctx', 'a', 'second', true],
		['ctx', 'b', '2', true],
	]);
});

test('VirtualURL covers VirtualURL base inputs, href/search sync with materialized searchParams, and scoped object URL registries', async () => {
	const { VirtualURL, VirtualBlob, createVirtualURLClass } =
		await loadWebPlatform();

	const base = new VirtualURL('https://example.com/dir/page?x=1');
	const rel = new VirtualURL('sub?k=v', base);
	assert.equal(rel.href, 'https://example.com/dir/sub?k=v');
	assert.equal(VirtualURL.canParse('other', base), true);
	assert.equal(VirtualURL.canParse('http://[::1', base), false);
	assert.equal(
		VirtualURL.parse('other', base)?.href,
		'https://example.com/dir/other',
	);
	assert.equal(VirtualURL.parse('http://[::1', base), null);

	const params = rel.searchParams;
	assert.equal(params.get('k'), 'v');
	rel.href = 'https://other.test/path?foo=bar&foo=baz';
	assert.equal(rel.searchParams, params);
	assert.deepEqual(params.getAll('foo'), ['bar', 'baz']);
	assert.equal(params.get('k'), null);

	rel.search = '?one=1';
	assert.deepEqual(Array.from(params.entries()), [['one', '1']]);
	params.set('one', '2');
	assert.equal(rel.search, '?one=2');
	params.delete('one');
	assert.equal(rel.search, '');

	assert.throws(() => VirtualURL.createObjectURL({}), TypeError);
	const scopeA = createVirtualURLClass('https://a.test');
	const scopeB = createVirtualURLClass('https://b.test');
	const blob = new VirtualBlob(['hello'], { type: 'text/plain' });
	const objUrl = scopeA.URL.createObjectURL(blob);
	assert.ok(objUrl.startsWith('blob:https://a.test/'));
	assert.equal(scopeA.URL.resolveObjectURL(objUrl), blob);
	assert.equal(scopeB.URL.resolveObjectURL(objUrl), null);
	scopeA.URL.revokeObjectURL(objUrl);
	assert.equal(scopeA.URL.resolveObjectURL(objUrl), null);
});

test('VirtualHeaders covers invalid init, whitespace trimming, control char rejection, and set-cookie overwrite', async () => {
	const { VirtualHeaders } = await loadWebPlatform();

	assert.throws(() => new VirtualHeaders(null), TypeError);
	assert.throws(() => new VirtualHeaders('bad'), TypeError);
	assert.throws(() => new VirtualHeaders([['x-only']]), TypeError);

	const h = new VirtualHeaders({ 'X-Pad': ' \t mid \t value \t ' });
	assert.equal(h.get('x-pad'), 'mid \t value');

	for (const bad of ['a\0b', 'a\nb', 'a\rb', 'a\u0100b']) {
		assert.throws(() => h.set('x-bad', bad), TypeError);
	}

	h.append('Set-Cookie', 'a=1; Path=/');
	h.append('set-cookie', 'b=2; Path=/');
	assert.deepEqual(h.getSetCookie(), ['a=1; Path=/', 'b=2; Path=/']);
	h.set('set-cookie', 'c=3; Path=/');
	assert.deepEqual(h.getSetCookie(), ['c=3; Path=/']);
	h.delete('set-cookie');
	assert.deepEqual(h.getSetCookie(), []);
	assert.equal(h.has('set-cookie'), false);
	assert.equal(h.get('set-cookie'), null);
});
