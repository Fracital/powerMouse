import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadDomCore() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export {
					VirtualDOMParser,
					VirtualXMLSerializer,
				} from './src/vdom/mdnDomCore.ts';
			`,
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

test('VirtualDOMParser handles valid XML, entities, comments, and reports parsererror on malformed XML', async () => {
	const { VirtualDOMParser } = await loadDomCore();
	const parser = new VirtualDOMParser();

	const okDoc = parser.parseFromString(
		'<?xml version="1.0"?><!-- hdr --><root a="1&amp;2"><item/>text &lt;hi&gt;</root>',
		'application/xml',
	);
	const root = okDoc.documentElement;
	assert.ok(root);
	assert.equal(root.localName, 'root');
	assert.equal(root.getAttribute('a'), '1&2');
	assert.equal(root.childNodes.length, 2);
	assert.equal(root.childNodes[0].localName, 'item');
	assert.equal(root.childNodes[1].textContent, 'text <hi>');

	// Malformed XML cases produce parsererror documents.
	const badInputs = [
		'',
		'<root><a></root>',
		'<root a="1" a="2"/>',
		'<root a=unquoted/>',
		'<root a="unterminated/>',
		'<a/><b/>',
		'<root><!-- unclosed',
		'<?unclosed',
	];
	for (const bad of badInputs) {
		const doc = parser.parseFromString(bad, 'text/xml');
		assert.equal(
			doc.documentElement?.localName,
			'parsererror',
			`expected parsererror for ${JSON.stringify(bad)}`,
		);
	}

	assert.throws(() => parser.parseFromString('<x/>', 'text/plain'), TypeError);
});

test('VirtualXMLSerializer escapes text, attributes, self-closing elements, and comments', async () => {
	const { VirtualDocument, VirtualXMLSerializer } = await loadDomCore();
	const doc = new VirtualDocument('https://example.test/');
	const serializer = new VirtualXMLSerializer();

	const root = doc.createElement('div');
	root.setAttribute('data-q', 'a"b&c<d>');
	root.appendChild(doc.createTextNode('1 < 2 & 3 > 2'));
	root.appendChild(doc.createComment(' note '));
	root.appendChild(doc.createElement('br'));

	const out = serializer.serializeToString(root);
	assert.equal(
		out,
		'<div data-q="a&quot;b&amp;c&lt;d&gt;">1 &lt; 2 &amp; 3 &gt; 2<!-- note --><br/></div>',
	);
});
