import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import esbuild from 'esbuild';

async function loadXmlStylesheet() {
	const entry = path.resolve('src/xmlStylesheet.ts');
	const res = await esbuild.build({
		stdin: {
			contents: `export { pseudoAttributes, stylesheetKind, mapStylesheetHref } from ${JSON.stringify(entry)};`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = res.outputFiles[0].text;
	const b64 = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/xmlStylesheet.ts pseudoAttributes, stylesheetKind, and mapStylesheetHref', () => {
	it('parses pseudo-attributes with XML entity unescaping and exact start/end offsets', async () => {
		const { pseudoAttributes } = await loadXmlStylesheet();
		const data = 'type="text/css" href=\'a.css?x=1&amp;y=&#x32;&apos;z&#33;\'';
		const attrs = pseudoAttributes(data);
		assert.ok(attrs);

		const href = attrs.get('href');
		assert.equal(href.value, "a.css?x=1&y=2'z!");
		assert.equal(
			data.slice(href.start, href.end),
			'a.css?x=1&amp;y=&#x32;&apos;z&#33;',
		);

		assert.equal(pseudoAttributes('a="1"b="2"'), null);
		assert.equal(pseudoAttributes('a="1" a="2"'), null);
		assert.equal(pseudoAttributes('href=unquoted'), null);
	});

	it('classifies stylesheetKind and rewrites href with XML attribute escaping', async () => {
		const { stylesheetKind, mapStylesheetHref } = await loadXmlStylesheet();

		assert.equal(stylesheetKind('href="s.css"'), 'css');
		assert.equal(stylesheetKind('type="text/css" href="s.css"'), 'css');
		assert.equal(stylesheetKind('type="text/xsl" href="s.xsl"'), 'xsl');
		assert.equal(stylesheetKind('type="application/xml" href="s.xml"'), 'xsl');
		assert.equal(stylesheetKind('alternate="yes" href="s.css"'), null);
		assert.equal(
			stylesheetKind('alternate="yes" title="Alt" href="s.css"'),
			'css',
		);
		assert.equal(stylesheetKind('type="text/plain" href="s.txt"'), null);

		const rewritten = mapStylesheetHref(
			'type="text/css" href="/a?x=1&amp;y=2"',
			(href) => `https://proxy.test/${href}&z="3"`,
		);
		assert.equal(
			rewritten,
			'type="text/css" href="https://proxy.test//a?x=1&amp;y=2&amp;z=&quot;3&quot;"',
		);
		assert.equal(
			mapStylesheetHref('type="text/css"', () => 'x'),
			null,
		);
		assert.equal(
			mapStylesheetHref('href="a.css"', () => null),
			null,
		);
	});
});
