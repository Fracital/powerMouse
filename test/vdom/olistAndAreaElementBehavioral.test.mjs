import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export {
					VirtualHTMLAreaElement,
					VirtualHTMLOListElement,
					createHtmlElementForTag,
				} from './src/vdom/mdnHtmlElements.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test('VirtualHTMLOListElement exposes reversed, start, and type', async () => {
	const { VirtualDocument, VirtualHTMLOListElement, createHtmlElementForTag } =
		await loadModules();
	const doc = new VirtualDocument();
	let id = 1;
	const el = (tag) => createHtmlElementForTag(doc, tag, id++);

	const ol = el('ol');
	assert.ok(ol instanceof VirtualHTMLOListElement);
	assert.equal(ol.reversed, false);
	assert.equal(ol.start, 1);
	assert.equal(ol.type, '');

	ol.appendChild(el('li'));
	ol.appendChild(el('li'));
	ol.appendChild(el('li'));
	ol.reversed = true;
	assert.equal(ol.hasAttribute('reversed'), true);
	assert.equal(ol.start, 3);

	ol.start = 7.9;
	assert.equal(ol.start, 7);
	assert.equal(ol.getAttribute('start'), '7');

	ol.type = 'a';
	assert.equal(ol.type, 'a');
	assert.equal(ol.getAttribute('type'), 'a');

	ol.reversed = false;
	assert.equal(ol.hasAttribute('reversed'), false);
});

test('VirtualHTMLAreaElement exposes hyperlink URL parts', async () => {
	const { VirtualDocument, VirtualHTMLAreaElement, createHtmlElementForTag } =
		await loadModules();
	const doc = new VirtualDocument();
	let id = 1;
	const el = (tag) => createHtmlElementForTag(doc, tag, id++);

	const area = el('area');
	assert.ok(area instanceof VirtualHTMLAreaElement);
	assert.equal(area.href, '');
	assert.equal(area.protocol, ':');
	assert.equal(area.pathname, '');
	assert.equal(area.search, '');
	assert.equal(area.hash, '');
	assert.equal(area.host, '');
	assert.equal(area.hostname, '');
	assert.equal(area.port, '');
	assert.equal(area.origin, '');

	area.href = 'https://example.com:8443/docs/page.html?tab=1#top';
	assert.equal(area.protocol, 'https:');
	assert.equal(area.host, 'example.com:8443');
	assert.equal(area.hostname, 'example.com');
	assert.equal(area.port, '8443');
	assert.equal(area.pathname, '/docs/page.html');
	assert.equal(area.search, '?tab=1');
	assert.equal(area.hash, '#top');
	assert.equal(area.origin, 'https://example.com:8443');

	area.pathname = '/next';
	area.search = '?q=2';
	area.hash = '#end';
	assert.equal(area.href, 'https://example.com:8443/next?q=2#end');
});
