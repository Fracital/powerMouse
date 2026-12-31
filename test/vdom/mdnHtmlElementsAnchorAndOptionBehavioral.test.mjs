import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM';
				export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('VirtualHTMLAnchorElement resolves href and mutates URL components safely', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	const a = createHtmlElementForTag(doc, 'a', 400);

	assert.equal(a.href, '');
	assert.equal(a.protocol, '');
	assert.equal(a.hostname, '');
	assert.equal(a.pathname, '');

	a.href = 'https://example.com:8443/docs/intro?a=1#top';
	assert.equal(a.protocol, 'https:');
	assert.equal(a.host, 'example.com:8443');
	assert.equal(a.hostname, 'example.com');
	assert.equal(a.port, '8443');
	assert.equal(a.pathname, '/docs/intro');

	a.protocol = 'http:';
	a.hostname = 'sub.example.org';
	a.port = '8080';
	assert.equal(a.href, 'http://sub.example.org:8080/docs/intro?a=1#top');
});

test('VirtualHTMLOptionElement tracks dirty selection, single-select exclusivity, and trimmed text', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	const select = createHtmlElementForTag(doc, 'select', 410);
	const o1 = createHtmlElementForTag(doc, 'option', 411);
	const o2 = createHtmlElementForTag(doc, 'option', 412);
	o1.textContent = '  First option \n\t';
	o2.textContent = 'Second';
	o1.defaultSelected = true;
	select.appendChild(o1);
	select.appendChild(o2);

	assert.equal(o1.text, 'First option');
	assert.equal(o1.selected, true);
	assert.equal(o2.selected, false);

	o2.selected = true;
	assert.equal(o1.selected, false);
	assert.equal(o2.selected, true);
	// defaultSelected attribute remains unchanged when dirty selected changes.
	assert.equal(o1.defaultSelected, true);

	o2.disabled = true;
	assert.equal(o2.disabled, true);
	o2.disabled = false;
	assert.equal(o2.disabled, false);
});
