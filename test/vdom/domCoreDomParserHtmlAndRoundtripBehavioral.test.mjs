import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadDomCore() {
	const result = await esbuild.build({
		stdin: {
			contents: `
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

test('VirtualDOMParser HTML mode handles doctype, head/body auto-wrapping, raw text, and entities', async () => {
	const { VirtualDOMParser } = await loadDomCore();
	const parser = new VirtualDOMParser();

	const doc = parser.parseFromString(
		'<!doctype html><p>hi &amp; &lt;bye&gt;</p><script>if (a < b && c > d) {}</script><style>.x > .y { color: red; }</style>',
		'text/html',
	);
	assert.ok(doc.documentElement);
	assert.equal(doc.documentElement.localName, 'html');
	assert.ok(doc.head);
	assert.ok(doc.body);

	const p = doc.body.querySelector('p');
	assert.ok(p);
	assert.equal(p.textContent, 'hi & <bye>');

	const script = doc.querySelector('script');
	assert.ok(script);
	assert.equal(script.textContent, 'if (a < b && c > d) {}');

	const style = doc.querySelector('style');
	assert.ok(style);
	assert.equal(style.textContent, '.x > .y { color: red; }');
});

test('VirtualXMLSerializer roundtrips parsed XML through VirtualDOMParser', async () => {
	const { VirtualDOMParser, VirtualXMLSerializer } = await loadDomCore();
	const parser = new VirtualDOMParser();
	const serializer = new VirtualXMLSerializer();

	const input =
		'<feed><entry id="1" label="a &amp; b">ok &lt;1&gt;</entry><empty/></feed>';
	const doc = parser.parseFromString(input, 'application/xml');
	const out = serializer.serializeToString(doc.documentElement);
	assert.equal(out, input);

	// Re-parsing serialized output produces identical XML.
	const doc2 = parser.parseFromString(out, 'application/xml');
	assert.equal(serializer.serializeToString(doc2.documentElement), input);
});
