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

test('VirtualURL lazy searchParams stay synchronized with href and search setters', async () => {
	const { VirtualURL } = await loadWebPlatform();

	const u = new VirtualURL('https://example.com/path?a=1&b=2');
	u.search = '?c=3';
	assert.equal(u.searchParams.get('c'), '3');
	assert.equal(u.searchParams.get('a'), null);

	u.searchParams.set('d', '4');
	assert.equal(u.search, '?c=3&d=4');

	u.href = 'https://example.org/other?x=9';
	assert.equal(u.searchParams.get('x'), '9');
	assert.equal(u.searchParams.get('c'), null);

	u.searchParams.delete('x');
	assert.equal(u.search, '');
	assert.equal(u.href, 'https://example.org/other');
});

test('VirtualURL.canParse and VirtualURL.parse handle valid, relative, base, and invalid URLs', async () => {
	const { VirtualURL } = await loadWebPlatform();

	assert.equal(VirtualURL.canParse('https://example.com/a'), true);
	assert.equal(VirtualURL.canParse('/rel', 'https://example.com/base'), true);
	const baseUrl = new VirtualURL('https://example.com/dir/page');
	assert.equal(VirtualURL.canParse('next', baseUrl), true);
	assert.equal(VirtualURL.canParse('http://[::1'), false);
	assert.equal(VirtualURL.canParse('/rel'), false);

	const parsed = VirtualURL.parse('next', baseUrl);
	assert.ok(parsed instanceof VirtualURL);
	assert.equal(parsed.href, 'https://example.com/dir/next');
	assert.equal(VirtualURL.parse('http://[::1'), null);
	assert.equal(VirtualURL.parse('/rel'), null);
});
