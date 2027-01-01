import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(result.outputFiles[0].text).toString('base64');
	return await import(url);
}

test('VirtualURLSearchParams.toString matches native URLSearchParams across ASCII, special chars, UTF-8, and surrogates', async () => {
	const { VirtualURLSearchParams } = await loadWebPlatform();
	const cases = [
		[],
		[['plain', 'value']],
		[
			['a', 'hello world'],
			['b', '!' + "'" + '()~*-._'],
			['c', '100% + a&b=c/d?e#f'],
		],
		[
			['k space', '  leading and trailing  '],
			['utf8', 'cafe-\u00e9-\u4e2d\u6587'],
			['emoji', 'hi \ud83d\ude00!'],
			['empty', ''],
			['', 'val'],
		],
	];
	for (const entries of cases) {
		const v = new VirtualURLSearchParams(entries);
		const n = new URLSearchParams(entries);
		assert.equal(v.toString(), n.toString());
	}
	// Lone surrogate parity
	const lone = [['x', 'a\ud800b']];
	assert.equal(
		new VirtualURLSearchParams(lone).toString(),
		new URLSearchParams(lone).toString(),
	);
});
