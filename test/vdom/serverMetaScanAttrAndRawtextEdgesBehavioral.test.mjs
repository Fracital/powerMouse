import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadMetaScan() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { collectMetaTags, metaAttr } from './src/server/metaScan.ts';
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

const { collectMetaTags, metaAttr } = await loadMetaScan();

describe('src/server/metaScan.ts rawtext, comment, and metaAttr edges', () => {
	test('collectMetaTags handles fake close tags, quotes, prefixes, and unterminated markup', () => {
		const html = `<!doctype html>
			<metadata name="skip">
			<1>
			<SCRIPT>const s = "</scriptx><meta name='fake'>";</SCRIPT	 >
			<STYLE>/* <meta name="instyle"> */</style/>
			<meta data-gt="a>b" data-sq='c>d' name="real1">
			<!-- <meta name="commented"> -->
			<meta name="real2"/>
			<!-- unterminated <meta name="never">`;

		assert.deepEqual(collectMetaTags(html), [
			`<meta data-gt="a>b" data-sq='c>d' name="real1">`,
			`<meta name="real2"/>`,
		]);

		assert.deepEqual(collectMetaTags('<meta name="unclosed"'), []);
		assert.deepEqual(collectMetaTags('<script><meta name="no-end">'), []);
	});

	test('metaAttr handles boolean attrs, quote styles, whitespace around =, nested attrs, and first-match rule', () => {
		const tag = `<meta / FLAG Name = 'first' data-x="content='fake'" content=unquoted name="second" />`;
		assert.equal(metaAttr(tag, 'flag'), '');
		assert.equal(metaAttr(tag, 'name'), 'first');
		assert.equal(metaAttr(tag, 'content'), 'unquoted');
		assert.equal(metaAttr(tag, 'missing'), null);
		assert.equal(metaAttr('<meta charset="utf-8">', 'charset'), 'utf-8');
		assert.equal(metaAttr('<meta foo=>', 'foo'), '');
	});
});
