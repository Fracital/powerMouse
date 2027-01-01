import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const built = esbuild.buildSync({
	entryPoints: [path.resolve('src/routeURL.ts')],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { parseDataURI } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('parseDataURI decodes clean base64 payloads and UTF-8 text accurately', () => {
	assert.deepEqual(parseDataURI('data:text/plain;base64,'), {
		mime: 'data:text/plain',
		attributes: ['base64'],
		data: '',
	});
	assert.equal(parseDataURI('data:text/plain;base64,YQ').data, 'a');
	assert.equal(parseDataURI('data:text/plain;base64,YWI').data, 'ab');
	assert.equal(parseDataURI('data:text/plain;base64,YQ==').data, 'a');
	const utf8Text = 'Hello \u00e9 \u4e2d\u6587 \ud83d\ude00';
	assert.equal(
		parseDataURI(
			`data:text/plain;charset=utf-8;base64,${Buffer.from(utf8Text).toString('base64')}`,
		).data,
		utf8Text,
	);
	const bigScript = 'function f(){return 1;}\n'.repeat(700);
	assert.equal(
		parseDataURI(
			`data:text/javascript;base64,${Buffer.from(bigScript).toString('base64')}`,
		).data,
		bigScript,
	);
});

test('parseDataURI preserves fallback for whitespace, invalid base64, and percent-encoded bodies', () => {
	const wsText = 'hello world test';
	const wsBody = Buffer.from(wsText)
		.toString('base64')
		.replace(/(.{6})/g, '$1 ');
	assert.equal(parseDataURI(`data:text/plain;base64,${wsBody}`).data, wsText);

	for (const bad of ['a', 'a=', 'aa=', 'aaaa==', '!!!']) {
		assert.equal(parseDataURI(`data:text/plain;base64,${bad}`).data, bad);
	}
	assert.equal(
		parseDataURI('data:text/javascript,%7Balert(1)%7D').data,
		'{alert(1)}',
	);
});
