import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadVirtualDOM() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { VirtualDocument } from './src/vdom/VirtualDOM.ts';`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${encoded}#${++harnessId}`);
}

const VOID_ELEMENTS = [
	'area',
	'base',
	'br',
	'col',
	'embed',
	'hr',
	'img',
	'input',
	'link',
	'meta',
	'param',
	'source',
	'track',
	'wbr',
];

test('all 14 HTML void elements serialize without closing tags and roundtrip attributes', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.test/');
	const wrap = doc.createElement('div');

	for (const tag of VOID_ELEMENTS) {
		const el = doc.createElement(tag);
		el.setAttribute('data-tag', tag);
		assert.equal(el.outerHTML, `<${tag} data-tag="${tag}">`);
		wrap.appendChild(el);
	}

	const html = wrap.innerHTML;
	for (const tag of VOID_ELEMENTS) {
		assert.equal(html.includes(`</${tag}>`), false, `unexpected </${tag}>`);
	}

	const parsed = doc.createElement('div');
	parsed.innerHTML = html;
	assert.equal(parsed.children.length, VOID_ELEMENTS.length);
	assert.equal(parsed.innerHTML, html);
	for (let i = 0; i < VOID_ELEMENTS.length; i++) {
		assert.equal(parsed.children[i].localName, VOID_ELEMENTS[i]);
		assert.equal(parsed.children[i].getAttribute('data-tag'), VOID_ELEMENTS[i]);
	}
});

test('non-void elements emit closing tags and innerHTML handles entities, comments, and SVG self-closing tags', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.test/');

	for (const tag of ['div', 'span', 'script']) {
		const el = doc.createElement(tag);
		assert.equal(el.outerHTML, `<${tag}></${tag}>`);
	}

	const host = doc.createElement('div');
	host.innerHTML =
		'<p>a&nbsp;b &copy; &#65; &#x41;<!-- x < y --><a href=https://a.test/x disabled>ok</a><svg><circle/><rect/></svg>';
	const p = host.children[0];
	assert.equal(p.tagName, 'P');
	assert.ok(p.textContent.includes('\u00a0'));
	assert.ok(p.textContent.includes('\u00a9'));
	assert.ok(p.textContent.includes('A A'));

	const a = host.querySelector('a');
	assert.equal(a?.getAttribute('href'), 'https://a.test/x');
	assert.equal(a?.getAttribute('disabled'), '');

	const svg = host.querySelector('svg');
	assert.equal(svg?.children.length, 2);
	assert.equal(svg?.children[0].localName, 'circle');
	assert.equal(svg?.children[1].localName, 'rect');
});
