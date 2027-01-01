import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadParams() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualURLSearchParams } from './src/realm/mdnWebPlatform.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { VirtualURLSearchParams } = await loadParams();

describe('VirtualURLSearchParams form-urlencoded fast path parity', () => {
	test('ASCII fast path, plus decoding, percent sequences, and unreserved encoding', () => {
		const p = new VirtualURLSearchParams(
			'alpha=123&hello=world+wide&empty=&unres=A-Z_a.z*09&bad=%ZZ%2',
		);
		assert.equal(p.get('alpha'), '123');
		assert.equal(p.get('hello'), 'world wide');
		assert.equal(p.get('empty'), '');
		assert.equal(p.get('unres'), 'A-Z_a.z*09');
		assert.equal(p.get('bad'), '%ZZ%2');
		assert.equal(
			p.toString(),
			'alpha=123&hello=world+wide&empty=&unres=A-Z_a.z*09&bad=%25ZZ%252',
		);
	});

	test('percent-encoded UTF-8, emoji, raw non-ASCII, and lone surrogates match exact decoding', () => {
		const utf8 = new VirtualURLSearchParams(
			'u=%C3%A9&e=%F0%9F%98%80&raw=caf\u00e9&lone=\uD800&mix=a+b%21c',
		);
		assert.equal(utf8.get('u'), '\u00e9');
		assert.equal(utf8.get('e'), '\u{1F600}');
		assert.equal(utf8.get('raw'), 'caf\u00e9');
		assert.equal(utf8.get('lone'), '\uFFFD');
		assert.equal(utf8.get('mix'), 'a b!c');

		const out = new VirtualURLSearchParams();
		out.set('u', '\u00e9');
		out.set('e', '\u{1F600}');
		out.set('s', 'a b!c');
		assert.equal(out.toString(), 'u=%C3%A9&e=%F0%9F%98%80&s=a+b%21c');
	});
});
