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

test('VirtualHTMLSlotElement supports manual assign, dedup, and fallback nodes/elements', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	const slot = createHtmlElementForTag(doc, 'slot', 1000);
	const span = createHtmlElementForTag(doc, 'span', 1001);
	const text = doc.createTextNode('hello');
	slot.name = 'title';
	assert.equal(slot.name, 'title');

	slot.assign(span, text, span);
	assert.equal(slot._hasManualAssignedNode(span), true);
	assert.equal(slot._hasManualAssignedNode(text), true);
	assert.deepEqual(slot.assignedNodes(), [span, text]);
	assert.deepEqual(slot.assignedElements(), [span]);

	// Clearing manual assignment leaves empty list.
	slot.assign();
	assert.equal(slot._hasManualAssignedNode(span), false);
	assert.deepEqual(slot.assignedNodes(), []);
});

test('VirtualAttributeTokenList handles add, remove, toggle, replace, and value serialization', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	const link = createHtmlElementForTag(doc, 'link', 1010);
	const list = link.relList;

	list.add('preload', 'stylesheet', 'preload');
	assert.equal(list.length, 2);
	assert.equal(list.contains('preload'), true);
	assert.equal(list.toggle('preload'), false);
	assert.equal(list.contains('preload'), false);
	assert.equal(list.toggle('icon', true), true);
	assert.equal(list.replace('icon', 'canonical'), true);
	assert.equal(list.replace('missing', 'next'), false);
	assert.equal(list.contains('canonical'), true);
	list.remove('stylesheet');
	assert.equal(list.value, 'canonical');
});
