import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/refresh.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { parseRefresh } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#refresh-w768`
);

test('parseRefresh handles delay-only, trailing separators, and decimal/garbage delays', () => {
	assert.deepEqual(parseRefresh('5'), { time: '5', url: null });
	assert.deepEqual(parseRefresh('  0  '), { time: '0', url: null });
	assert.deepEqual(parseRefresh('5;'), { time: '5', url: null });
	assert.deepEqual(parseRefresh('5,   '), { time: '5', url: null });
	assert.deepEqual(parseRefresh('5.5; url=https://example.com'), {
		time: '5.5',
		url: 'https://example.com',
	});
	assert.deepEqual(parseRefresh('5abc, https://example.com/next'), {
		time: '5abc',
		url: 'https://example.com/next',
	});
	assert.deepEqual(parseRefresh(''), { time: '', url: null });
});

test('parseRefresh handles omitted url=, case-insensitive URL, quotes with semicolons, and whitespace', () => {
	assert.deepEqual(parseRefresh('0; URL = https://example.com/path?a=1&b=2'), {
		time: '0',
		url: 'https://example.com/path?a=1&b=2',
	});
	assert.deepEqual(parseRefresh('3; https://example.com/no-url-key'), {
		time: '3',
		url: 'https://example.com/no-url-key',
	});
	assert.deepEqual(parseRefresh('2 "https://example.com/a;b=1"'), {
		time: '2',
		url: 'https://example.com/a;b=1',
	});
	assert.deepEqual(parseRefresh("1; url='https://example.com/c;d=2' ignored"), {
		time: '1',
		url: 'https://example.com/c;d=2',
	});
	assert.deepEqual(parseRefresh('4; url=""'), { time: '4', url: null });
	assert.deepEqual(parseRefresh('4; url=   \t\n  '), {
		time: '4',
		url: null,
	});
	assert.deepEqual(parseRefresh('4; url=\u00a0javascript:alert(1)'), {
		time: '4',
		url: '\u00a0javascript:alert(1)',
	});
});
