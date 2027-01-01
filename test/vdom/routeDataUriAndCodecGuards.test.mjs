import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule(entry) {
	const result = await build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('parseDataURI preserves attributes and handles missing comma and base64', async () => {
	const { parseDataURI } = await loadModule('src/routeURL.ts');

	const plain = parseDataURI('text/html;charset=utf-8,<h1>hi</h1>');
	assert.equal(plain.mime, 'text/html');
	assert.deepEqual(plain.attributes, ['charset=utf-8']);
	assert.equal(plain.data, '<h1>hi</h1>');

	const b64 = parseDataURI('text/plain;charset=utf-8;base64,aGVsbG8=');
	assert.equal(b64.mime, 'text/plain');
	assert.deepEqual(b64.attributes, ['charset=utf-8', 'base64']);
	assert.equal(b64.data, 'hello');

	const b64Upper = parseDataURI('text/plain;BASE64,aGVsbG8=');
	assert.equal(b64Upper.mime, 'text/plain');
	assert.deepEqual(b64Upper.attributes, ['BASE64']);
	assert.equal(b64Upper.data, 'hello');

	// RFC 2397 / Fetch: only a trailing base64 token triggers base64 decoding.
	const nonTrailing = parseDataURI('text/plain;base64;charset=utf-8,aGVsbG8=');
	assert.equal(nonTrailing.mime, 'text/plain');
	assert.deepEqual(nonTrailing.attributes, ['base64', 'charset=utf-8']);
	assert.equal(nonTrailing.data, 'aGVsbG8=');

	const noComma = parseDataURI('text/plain');
	assert.equal(noComma.mime, 'text/plain');
	assert.deepEqual(noComma.attributes, []);
	assert.equal(noComma.data, '');
});

test('decodeCodecURI preserves invalid or truncated dollar escapes instead of emitting NUL', async () => {
	const { decodeCodecURI, encodeCodecURI } = await loadModule('src/Codecs.ts');

	assert.equal(decodeCodecURI(encodeCodecURI('a?b=c&d=1')), 'a?b=c&d=1');
	assert.equal(decodeCodecURI('foo$'), 'foo$');
	assert.equal(decodeCodecURI('foo$2'), 'foo$2');
	assert.equal(decodeCodecURI('foo$zz'), 'foo$zz');
	assert.equal(decodeCodecURI('foo$2g'), 'foo$2g');
	assert.equal(decodeCodecURI('foo$20bar'), 'foo bar');
});
