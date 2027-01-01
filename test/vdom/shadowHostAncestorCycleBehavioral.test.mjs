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

test('pre-insertion validity rejects host-including ancestor cycles across ShadowRoot and template.content', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	doc._onElementCreated = null;

	const outer = createHtmlElementForTag(doc, 'div');
	const host = createHtmlElementForTag(doc, 'div');
	const sr = host.attachShadow({ mode: 'open' });
	const inner = createHtmlElementForTag(doc, 'span');
	sr.appendChild(inner);
	outer.appendChild(host);
	doc.appendChild(outer);

	assert.throws(
		() => sr.appendChild(host),
		(err) => err?.name === 'HierarchyRequestError',
	);
	assert.throws(
		() => sr.appendChild(outer),
		(err) => err?.name === 'HierarchyRequestError',
	);
	assert.throws(
		() => inner.appendChild(host),
		(err) => err?.name === 'HierarchyRequestError',
	);
	assert.throws(
		() => inner.appendChild(outer),
		(err) => err?.name === 'HierarchyRequestError',
	);

	// Node.contains() must remain non-shadow-crossing.
	assert.equal(host.contains(inner), false);

	// template.content.appendChild(tpl) must throw HierarchyRequestError.
	const tpl = createHtmlElementForTag(doc, 'template');
	assert.throws(
		() => tpl.content.appendChild(tpl),
		(err) => err?.name === 'HierarchyRequestError',
	);
});
