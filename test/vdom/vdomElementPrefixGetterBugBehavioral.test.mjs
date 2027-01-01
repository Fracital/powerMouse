import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVDOM() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('VirtualElement.prefix returns namespace prefix or null', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();

	const xmlEl = doc.createElementNS(
		'http://www.w3.org/XML/1998/namespace',
		'xml:lang',
	);
	assert.equal(xmlEl.prefix, 'xml');
	assert.equal(xmlEl.localName, 'lang');
	assert.equal(xmlEl.namespaceURI, 'http://www.w3.org/XML/1998/namespace');

	const svgEl = doc.createElementNS('http://www.w3.org/2000/svg', 'svg:rect');
	assert.equal(svgEl.prefix, 'svg');
	assert.equal(svgEl.localName, 'rect');

	// Mixed-case prefix on HTML element preserves original prefix case.
	const htmlPrefixed = doc.createElementNS(
		'http://www.w3.org/1999/xhtml',
		'My:Tag',
	);
	assert.equal(htmlPrefixed.prefix, 'My');

	const plain = doc.createElement('div');
	assert.equal(plain.prefix, null);
});
