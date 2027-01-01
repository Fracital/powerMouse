import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const built = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('escapeText and escapeAttr preserve exact HTML serialization with native includes fast-skip guards', async () => {
	const src = readFileSync('src/vdom/VirtualDOM.ts', 'utf8');
	assert.match(
		src,
		/function escapeText\(text: string\): string \{\s*if \(!text\.includes\('&'\) && !text\.includes\('<'\) && !text\.includes\('>'\)\) return text;/,
	);
	assert.match(
		src,
		/function escapeAttr\(value: string\): string \{\s*if \(\s*!value\.includes\('&'\) &&\s*!value\.includes\('"'\)\s*&&\s*!value\.includes\('<'\) &&\s*!value\.includes\('>'\)\s*\)\s*return value;/,
	);

	const { parseHTMLDocument } = await loadVirtualDOM();
	const doc = parseHTMLDocument(
		'<!doctype html><html><body></body></html>',
		'https://example.test/',
	);

	const textCases = [
		['', ''],
		['plain ascii text 123', 'plain ascii text 123'],
		['quotes \'single\' and "double"', 'quotes \'single\' and "double"'],
		[
			'unicode cafe \u00a0 line\nbreak\ttab',
			'unicode cafe \u00a0 line\nbreak\ttab',
		],
		['&', '&amp;'],
		['<', '&lt;'],
		['>', '&gt;'],
		['&leading', '&amp;leading'],
		['trailing>', 'trailing&gt;'],
		['a & b < c > d', 'a &amp; b &lt; c &gt; d'],
		['&&<<>>', '&amp;&amp;&lt;&lt;&gt;&gt;'],
	];

	for (const [raw, expected] of textCases) {
		const el = doc.createElement('p');
		el.textContent = raw;
		assert.equal(el.innerHTML, expected, `text case: ${JSON.stringify(raw)}`);
		assert.equal(
			el.outerHTML,
			`<p>${expected}</p>`,
			`outerHTML text case: ${JSON.stringify(raw)}`,
		);
	}

	const attrCases = [
		['', ''],
		['plain-attr_value 123', 'plain-attr_value 123'],
		["single 'quote' ok", "single 'quote' ok"],
		['unicode \u00a0 value', 'unicode \u00a0 value'],
		['&', '&amp;'],
		['"', '&quot;'],
		['<', '&lt;'],
		['>', '&gt;'],
		['"start', '&quot;start'],
		['end&', 'end&amp;'],
		['a & b "c" <d> e', 'a &amp; b &quot;c&quot; &lt;d&gt; e'],
		['&"<>', '&amp;&quot;&lt;&gt;'],
	];

	for (const [raw, expected] of attrCases) {
		const el = doc.createElement('div');
		el.setAttribute('data-v', raw);
		assert.equal(
			el.outerHTML,
			`<div data-v="${expected}"></div>`,
			`attr case: ${JSON.stringify(raw)}`,
		);
	}
});
