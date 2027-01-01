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

const { completeLength } = await loadModule('src/inject/dom/writeTokenizer.ts');
const { markupScriptSite, codePlace, handlerPlace } = await loadModule(
	'src/inject/dom/markupPlaces.ts',
);

describe('src/inject/dom/writeTokenizer and markupPlaces behavioral', () => {
	test('completeLength holds incomplete tags, attributes, comments, CDATA, and raw text elements', () => {
		// Complete markup and bare '<' consume the whole input.
		const full = '<div>hello</div><br/>';
		assert.equal(completeLength(full), full.length);
		assert.equal(completeLength('2 < 3'), 5);

		// Split tag, unclosed quotes, and unquoted attribute wait at anchor.
		assert.equal(completeLength('<p>ok</p><scr'), 9);
		assert.equal(completeLength('hi<a href="unclosed'), 2);
		assert.equal(completeLength('hi<a href=unclosed'), 2);
		assert.equal(completeLength('<a title="ok" b="1">x</a>'), 25);

		// Comments, <! prefixes, and CDATA sections.
		assert.equal(completeLength('a<!-- open'), 1);
		assert.equal(completeLength('a<!-- ok -->b'), 13);
		assert.equal(completeLength('a<!-->b'), 7);
		assert.equal(completeLength('a<!doc'), 1);
		assert.equal(completeLength('a<![CDATA[open'), 1);
		assert.equal(completeLength('a<![CDATA[ok]]>b'), 16);

		// Raw text elements including script double-escape and plaintext.
		assert.equal(completeLength('x<script>var a=1;</scriptx>'), 1);
		assert.equal(completeLength('x<script>var a=1;</SCRIPT>y'), 27);
		assert.equal(
			completeLength('x<script><!-- <script></script> --></script>y'),
			45,
		);
		assert.equal(completeLength('x<script><!-- <script></script> -->'), 1);
		assert.equal(completeLength('x<style>a{}</style>'), 19);
		assert.equal(completeLength('x<textarea>open'), 1);
		assert.equal(completeLength('x<plaintext>forever'), 1);
	});

	test('markupScriptSite, codePlace, and handlerPlace locate scripts and decoded handlers', () => {
		const markup = [
			'<!doctype html>',
			'<!-- <script>ignored()</script> -->',
			'<script>var a = 1;\r\nvar b = 2;</script>',
			'<script>var c = 3;</script>',
			'<button onclick="go(&quot;x&quot;)&#x21;&amp;y">ok</button>',
		].join('\n');
		const client = {
			url: { url: new URL('https://example.com/page?q=1#hash') },
			markupSoFar: markup,
		};

		// Violation site strips query/fragment and reports 1-based line and column.
		const site = markupScriptSite(client, 'var a = 1;\nvar b = 2;');
		assert.deepEqual(site, ['https://example.com/page', 3, 9]);
		// Second scan advances past the first script.
		const site2 = markupScriptSite(client, 'var c = 3;');
		assert.deepEqual(site2, ['https://example.com/page', 5, 9]);
		assert.equal(markupScriptSite(client, 'var a = 1;\nvar b = 2;'), undefined);

		// codePlace returns 0-based line and column offset.
		assert.deepEqual(codePlace(client, 'var a = 1;\nvar b = 2;'), [2, 8]);
		assert.deepEqual(codePlace(client, 'var c = 3;'), [4, 8]);

		// handlerPlace decodes named/hex references and returns start-tag end position.
		const place = handlerPlace(client, 'ONCLICK', 'go("x")!&y');
		const buttonTagEnd = markup.indexOf('>ok</button>') + 1;
		const lineStart = markup.lastIndexOf('\n', buttonTagEnd) + 1;
		assert.deepEqual(place, [5, buttonTagEnd - lineStart]);
		assert.equal(handlerPlace(client, 'onclick', 'missing()'), undefined);
	});
});
