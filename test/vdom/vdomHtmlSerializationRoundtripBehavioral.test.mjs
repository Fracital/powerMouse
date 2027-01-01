import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { VirtualDocument } = mod;

function makeDoc() {
	const doc = new VirtualDocument('https://example.com/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	return { doc, body };
}

describe('src/vdom/VirtualDOM.ts innerHTML, outerHTML, void, raw-text, and escaping', () => {
	test('escapes text, attributes, and roundtrips entities and comments', () => {
		const { doc, body } = makeDoc();
		const box = doc.createElement('div');
		box.setAttribute('data-q', 'a"b&c<d>e');
		box.appendChild(doc.createTextNode('1 < 2 & 3 > 1'));
		box.appendChild(doc.createComment('hi'));
		body.appendChild(box);

		assert.equal(box.innerHTML, '1 &lt; 2 &amp; 3 &gt; 1<!--hi-->');
		assert.match(box.outerHTML, /^<div data-q="a&quot;b&amp;c&lt;d&gt;e">/);
		assert.match(box.outerHTML, /<\/div>$/);

		const target = doc.createElement('div');
		body.appendChild(target);
		target.innerHTML = box.outerHTML;
		const cloned = target.firstElementChild;
		assert.ok(cloned);
		assert.equal(cloned.getAttribute('data-q'), 'a"b&c<d>e');
		assert.equal(cloned.textContent, '1 < 2 & 3 > 1');
		assert.equal(cloned.childNodes[1].nodeType, 8);
		assert.equal(cloned.childNodes[1].data, 'hi');
	});

	test('serializes void tags without closing tags and keeps raw-text script/style unescaped', () => {
		const { doc, body } = makeDoc();
		const holder = doc.createElement('div');
		body.appendChild(holder);

		const br = doc.createElement('br');
		const img = doc.createElement('img');
		img.setAttribute('src', 'x.png');
		const script = doc.createElement('script');
		script.textContent = 'if (a < b && c > d) {}';
		const style = doc.createElement('style');
		style.textContent = 'div > span { content: "a&b"; }';

		holder.appendChild(br);
		holder.appendChild(img);
		holder.appendChild(script);
		holder.appendChild(style);

		assert.equal(br.outerHTML, '<br>');
		assert.equal(img.outerHTML, '<img src="x.png">');
		assert.equal(script.innerHTML, 'if (a < b && c > d) {}');
		assert.equal(style.innerHTML, 'div > span { content: "a&b"; }');
		assert.doesNotMatch(holder.innerHTML, /<\/br>|<\/img>/);
	});
});
