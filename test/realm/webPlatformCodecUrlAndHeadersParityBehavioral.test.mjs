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

test('VirtualTextEncoder and VirtualTextDecoder match native encodeInto surrogate pairs, BOM handling, and fatal UTF-8', async () => {
	const { VirtualTextEncoder, VirtualTextDecoder } = await loadWebPlatform();

	const vEnc = new VirtualTextEncoder();
	const nEnc = new TextEncoder();
	const vBuf = new Uint8Array(5);
	const nBuf = new Uint8Array(5);
	const sample = 'a\u{1f600}z';
	assert.deepEqual(
		vEnc.encodeInto(sample, vBuf),
		nEnc.encodeInto(sample, nBuf),
	);
	assert.deepEqual(vBuf, nBuf);

	const bomBytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x6f, 0x6b]);
	assert.equal(new VirtualTextDecoder('utf-8').decode(bomBytes), 'ok');
	assert.equal(
		new VirtualTextDecoder('utf-8', { ignoreBOM: true }).decode(bomBytes),
		'\ufeffok',
	);

	const invalidUtf8 = new Uint8Array([0xff, 0xfe]);
	assert.throws(
		() => new VirtualTextDecoder('utf-8', { fatal: true }).decode(invalidUtf8),
		TypeError,
	);
	assert.equal(
		new VirtualTextDecoder('utf-8').decode(invalidUtf8),
		'\ufffd\ufffd',
	);
});

test('VirtualURL and VirtualURLSearchParams match native size, two-arg has/delete, sort, canParse, and parse', async () => {
	const { VirtualURL, VirtualURLSearchParams } = await loadWebPlatform();

	const vsp = new VirtualURLSearchParams('?b=2&a=1&a=3&space=hi+there');
	const nsp = new URLSearchParams('?b=2&a=1&a=3&space=hi+there');
	assert.equal(vsp.size, nsp.size);
	assert.equal(vsp.has('a', '3'), nsp.has('a', '3'));
	assert.equal(vsp.has('a', '9'), nsp.has('a', '9'));
	vsp.delete('a', '1');
	nsp.delete('a', '1');
	vsp.sort();
	nsp.sort();
	assert.equal(vsp.toString(), nsp.toString());

	assert.equal(VirtualURL.canParse('https://example.test/p'), true);
	assert.equal(VirtualURL.canParse('not a url'), false);
	assert.equal(VirtualURL.parse('not a url'), null);
	const parsed = VirtualURL.parse('/rel?x=1', 'https://example.test/base/');
	assert.equal(
		parsed?.href,
		URL.parse('/rel?x=1', 'https://example.test/base/')?.href,
	);
});

test('VirtualHeaders matches native getSetCookie and rejects CRLF and NUL bytes', async () => {
	const { VirtualHeaders } = await loadWebPlatform();

	const vh = new VirtualHeaders([
		['Set-Cookie', 'a=1; Path=/'],
		['set-cookie', 'b=2; Path=/'],
		['X-Test', '  val  '],
	]);
	const nh = new Headers([
		['Set-Cookie', 'a=1; Path=/'],
		['set-cookie', 'b=2; Path=/'],
		['X-Test', '  val  '],
	]);
	assert.deepEqual(vh.getSetCookie(), nh.getSetCookie());
	assert.equal(vh.get('x-test'), nh.get('x-test'));

	for (const bad of ['x\ry', 'x\ny', 'x\0y']) {
		assert.throws(() => vh.set('x-bad', bad), TypeError);
	}
});
