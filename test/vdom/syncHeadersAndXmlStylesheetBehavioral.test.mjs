import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { headersRecord } = await loadModule('src/syncHeaders.ts');
const { mapStylesheetHref, pseudoAttributes, stylesheetKind } =
	await loadModule('src/xmlStylesheet.ts');

describe('src/syncHeaders headersRecord', () => {
	test('merges case-insensitive duplicates across pairs, Headers, and records, and handles __proto__', () => {
		assert.equal(headersRecord(null), undefined);
		assert.equal(headersRecord(undefined), undefined);

		const fromPairs = headersRecord([
			['X-Test', '1'],
			['x-test', '2'],
			['__proto__', 'safe'],
		]);
		assert.equal(Object.getPrototypeOf(fromPairs), null);
		assert.equal(fromPairs['x-test'], '1, 2');
		assert.equal(fromPairs.__proto__, 'safe');
		assert.equal({}.polluted, undefined);

		const h = new Headers();
		h.append('Accept', 'text/html');
		h.append('accept', 'application/xml');
		const fromHeaders = headersRecord(h);
		assert.equal(fromHeaders.accept, 'text/html, application/xml');

		const fromObj = headersRecord({ 'X-A': 'one', 'x-a': 'two' });
		assert.equal(fromObj['x-a'], 'one, two');
	});
});

describe('src/xmlStylesheet pseudoAttributes, stylesheetKind, and mapStylesheetHref', () => {
	test('handles css/xsl kinds, alternate title check, duplicates, spacing, entities, and href remapping', () => {
		assert.equal(stylesheetKind('href="a.css"'), 'css');
		assert.equal(stylesheetKind('type="text/xsl" href="a.xsl"'), 'xsl');
		assert.equal(stylesheetKind('alternate="yes" href="a.css"'), null);
		assert.equal(
			stylesheetKind('alternate="yes" title="Alt" href="a.css"'),
			'css',
		);
		assert.equal(pseudoAttributes('href="a" href="b"'), null);
		assert.equal(pseudoAttributes('href="a"type="text/css"'), null);

		const attrs = pseudoAttributes('href="a.css?x=1&amp;y=&#x32;"');
		assert.equal(attrs?.get('href')?.value, 'a.css?x=1&y=2');

		const mapped = mapStylesheetHref(
			'type="text/css" href="a.css?x=1&amp;y=2"',
			(href) => `/proxy/${href}&z="3"`,
		);
		assert.equal(
			mapped,
			'type="text/css" href="/proxy/a.css?x=1&amp;y=2&amp;z=&quot;3&quot;"',
		);
	});
});
