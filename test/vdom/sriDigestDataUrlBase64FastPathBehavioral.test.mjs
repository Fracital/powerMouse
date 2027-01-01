import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const built = esbuild.buildSync({
	entryPoints: [path.resolve('src/sriDigest.ts')],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { dataURLBytes } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('dataURLBytes: decodes clean base64 payloads of various sizes and paddings', () => {
	assert.deepEqual(dataURLBytes('data:text/plain;base64,'), new Uint8Array(0));
	assert.deepEqual(
		dataURLBytes('data:text/plain;base64,YQ'),
		new Uint8Array(Buffer.from('a')),
	);
	assert.deepEqual(
		dataURLBytes('data:text/plain;base64,YWI'),
		new Uint8Array(Buffer.from('ab')),
	);
	assert.deepEqual(
		dataURLBytes('data:text/plain;base64,YQ=='),
		new Uint8Array(Buffer.from('a')),
	);
	assert.deepEqual(
		dataURLBytes('data:text/plain;base64,YWI='),
		new Uint8Array(Buffer.from('ab')),
	);
	const large = Buffer.alloc(16384, 0x5a);
	assert.deepEqual(
		dataURLBytes(
			`data:application/octet-stream;base64,${large.toString('base64')}`,
		),
		new Uint8Array(large),
	);
});

test('dataURLBytes: rejects malformed clean base64 lengths and padding', () => {
	for (const bad of [
		'a',
		'a=',
		'aa=',
		'a==',
		'aaaa=',
		'aaaa==',
		'==',
		'====',
	]) {
		assert.equal(
			dataURLBytes(`data:text/plain;base64,${bad}`),
			null,
			`expected null for ${bad}`,
		);
	}
});

test('dataURLBytes: keeps whitespace, percent-encoded, and non-base64 paths exact', () => {
	const wsPayload = Buffer.from('hello world, base64 with whitespace!');
	const wsBody = wsPayload.toString('base64').replace(/(.{8})/g, '$1\n ');
	assert.deepEqual(
		dataURLBytes(`data:text/plain;base64,${wsBody}#ignored`),
		new Uint8Array(wsPayload),
	);
	assert.deepEqual(
		dataURLBytes('data:text/plain;base64,SGVsbG8gV29ybGQ%3D'),
		new Uint8Array(Buffer.from('Hello World')),
	);
	assert.deepEqual(
		dataURLBytes('data:text/plain,hello%20world#frag'),
		new Uint8Array(Buffer.from('hello world')),
	);
	assert.equal(dataURLBytes('https://example.com'), null);
});
