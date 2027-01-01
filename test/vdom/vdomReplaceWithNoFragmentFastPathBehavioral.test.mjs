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

test('replaceWith skips fragment allocation when no observers and handles self-inclusion and empty args', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	doc.appendChild(root);

	const a = doc.createElement('a');
	const b = doc.createElement('b');
	const c = doc.createElement('c');
	root.appendChild(a);
	root.appendChild(b);
	root.appendChild(c);

	const x = doc.createElement('x');
	b.replaceWith(x);
	assert.deepEqual(
		Array.from(root.childNodes).map((n) => n.localName),
		['a', 'x', 'c'],
	);

	const y = doc.createElement('y');
	const z = doc.createElement('z');
	x.replaceWith(y, 'mid', z);
	assert.deepEqual(
		Array.from(root.childNodes).map((n) =>
			n.nodeType === 3 ? '#text' : n.localName,
		),
		['a', 'y', '#text', 'z', 'c'],
	);

	// Self-inclusion falls back to fragment viable-sibling logic.
	const w = doc.createElement('w');
	y.replaceWith(w, y);
	assert.deepEqual(
		Array.from(root.childNodes).map((n) =>
			n.nodeType === 3 ? '#text' : n.localName,
		),
		['a', 'w', 'y', '#text', 'z', 'c'],
	);

	// Empty replaceWith removes node.
	w.replaceWith();
	assert.deepEqual(
		Array.from(root.childNodes).map((n) =>
			n.nodeType === 3 ? '#text' : n.localName,
		),
		['a', 'y', '#text', 'z', 'c'],
	);
});
