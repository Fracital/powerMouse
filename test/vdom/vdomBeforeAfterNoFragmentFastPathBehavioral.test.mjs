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

test('before and after insert single, multiple, and string nodes without fragment churn', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	doc.appendChild(root);

	const anchor = doc.createElement('span');
	root.appendChild(anchor);

	const a = doc.createElement('em');
	const b = doc.createElement('b');
	const c = doc.createElement('i');
	anchor.before(a);
	anchor.before(b, 'x', c);

	const d = doc.createElement('u');
	const e = doc.createElement('s');
	anchor.after(d);
	anchor.after(e, 'y');

	const expectedTags = ['em', 'b', '#text', 'i', 'span', 's', '#text', 'u'];
	const actualTags = Array.from(root.childNodes).map((n) =>
		n.nodeType === 3 ? '#text' : n.localName,
	);
	assert.deepEqual(actualTags, expectedTags);

	// Re-inserting self or sibling uses viable-sibling fallback properly.
	anchor.before(anchor);
	anchor.after(anchor);
	assert.equal(root.childNodes[4], anchor);
	assert.equal(root.childNodes.length, 8);
});
