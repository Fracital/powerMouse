import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test('replaceChildren throws HierarchyRequestError without destroying existing children', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const parent = doc.createElement('div');
	const child = doc.createElement('section');
	const grand = doc.createElement('span');
	grand.id = 'g';
	child.appendChild(grand);
	parent.appendChild(child);
	doc.appendChild(parent);

	// Self insertion must throw and preserve existing children.
	assert.throws(
		() => parent.replaceChildren(parent),
		(err) => err?.name === 'HierarchyRequestError',
	);
	assert.equal(parent.firstChild, child);
	assert.equal(child.firstChild, grand);

	// Ancestor insertion must throw and preserve existing descendant.
	assert.throws(
		() => child.replaceChildren(parent),
		(err) => err?.name === 'HierarchyRequestError',
	);
	assert.equal(child.firstChild, grand);
	assert.equal(grand.parentNode, child);

	// Valid document node insertion must throw and preserve existing children.
	assert.throws(
		() => child.replaceChildren(doc),
		(err) => err?.name === 'HierarchyRequestError',
	);
	assert.equal(child.firstChild, grand);

	// Valid replacement still works.
	const replacement = doc.createElement('p');
	child.replaceChildren(replacement);
	assert.equal(child.childNodes.length, 1);
	assert.equal(child.firstChild, replacement);

	// Document.replaceChildren with two elements or text throws without wiping documentElement.
	const a = doc.createElement('div');
	const b = doc.createElement('div');
	assert.throws(
		() => doc.replaceChildren(a, b),
		(err) => err?.name === 'HierarchyRequestError',
	);
	assert.equal(doc.documentElement, parent);

	assert.throws(
		() => doc.replaceChildren('text'),
		(err) => err?.name === 'HierarchyRequestError',
	);
	assert.equal(doc.documentElement, parent);

	const frag = doc.createDocumentFragment();
	frag.appendChild(a);
	frag.appendChild(b);
	assert.throws(
		() => doc.replaceChildren(frag),
		(err) => err?.name === 'HierarchyRequestError',
	);
	assert.equal(doc.documentElement, parent);
});
