import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: [
				"export { VirtualDocument } from './src/vdom/VirtualDOM.ts';",
				"export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';",
			].join('\n'),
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

test('select.options exposes item() and namedItem() while preserving array behavior', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	doc._onElementCreated = null;
	const select = createHtmlElementForTag(doc, 'select');
	const a = createHtmlElementForTag(doc, 'option');
	a.id = 'first';
	a.setAttribute('value', 'a');
	const b = createHtmlElementForTag(doc, 'option');
	b.setAttribute('name', 'second');
	b.setAttribute('value', 'b');
	select.appendChild(a);
	select.appendChild(b);

	const opts = select.options;
	assert.equal(Array.isArray(opts), true);
	assert.equal(opts.length, 2);
	assert.equal(opts[0], a);
	assert.equal(opts[1], b);
	assert.equal(opts.item(0), a);
	assert.equal(opts.item(1), b);
	assert.equal(opts.item(-1), null);
	assert.equal(opts.item(9), null);
	assert.equal(opts.namedItem('first'), a);
	assert.equal(opts.namedItem('second'), b);
	assert.equal(opts.namedItem('missing'), null);
	assert.equal(opts.namedItem(''), null);
});
