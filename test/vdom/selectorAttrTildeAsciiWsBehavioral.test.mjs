import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	entryPoints: ['src/vdom/VirtualDOM.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { VirtualDocument } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

test('SelectorEngine [attr~=val] treats only CSS ASCII whitespace as separators', () => {
	const doc = new VirtualDocument();
	const el = doc.createElement('div');

	el.setAttribute('class', 'a\u00a0b');
	assert.equal(el.matches('[class~="a\u00a0b"]'), true);
	assert.equal(el.matches('[class~="a"]'), false);

	el.setAttribute('class', 'c\x0bd');
	assert.equal(el.matches('[class~="c\x0bd"]'), true);
	assert.equal(el.matches('[class~="c"]'), false);

	el.setAttribute('class', 'foo\tbar\nbaz\fqux\rquux end');
	for (const tok of ['foo', 'bar', 'baz', 'qux', 'quux', 'end']) {
		assert.equal(el.matches(`[class~="${tok}"]`), true);
	}
	assert.equal(el.matches('[class~="foo bar"]'), false);
});
