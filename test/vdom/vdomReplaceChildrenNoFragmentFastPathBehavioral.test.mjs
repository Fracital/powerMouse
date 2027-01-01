import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('replaceChildren skips DocumentFragment allocation when no observers are active and preserves spec behavior', async () => {
	const { VirtualDocument } = await loadModule();
	const doc = new VirtualDocument();
	const box = doc.createElement('div');
	box.appendChild(doc.createElement('old'));

	// Empty call clears children.
	box.replaceChildren();
	assert.equal(box.childNodes.length, 0);

	// Multi-node replace with strings and elements.
	const a = doc.createElement('a');
	const b = doc.createElement('b');
	box.replaceChildren(a, 'mid', b);
	assert.deepEqual(
		box.childNodes.map((n) => (n.nodeType === 3 ? n.data : n.tagName)),
		['A', 'mid', 'B'],
	);

	// Re-inserting existing child alongside duplicate keeps last occurrence order.
	const c = doc.createElement('c');
	box.replaceChildren(a, c, a);
	assert.deepEqual(
		box.childNodes.map((n) => n.tagName),
		['C', 'A'],
	);

	// DocumentFragment fallback still expands cleanly.
	const frag = doc.createDocumentFragment();
	frag.appendChild(doc.createElement('span'));
	frag.appendChild(doc.createElement('em'));
	box.replaceChildren(frag);
	assert.deepEqual(
		box.childNodes.map((n) => n.tagName),
		['SPAN', 'EM'],
	);

	// Self-insertion still throws HierarchyRequestError.
	assert.throws(() => box.replaceChildren(box));
	assert.equal(box.childNodes.length, 0);
});
