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

test('Document.appendChild validates DocumentFragment hierarchy rules', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();

	// Fragment with 2 elements must throw HierarchyRequestError.
	const twoEls = doc.createDocumentFragment();
	twoEls.appendChild(doc.createElement('div'));
	twoEls.appendChild(doc.createElement('span'));
	assert.throws(
		() => doc.appendChild(twoEls),
		(err) => err?.name === 'HierarchyRequestError',
	);
	assert.equal(doc.childNodes.length, 0);

	// Fragment with element + text node must throw HierarchyRequestError.
	const withText = doc.createDocumentFragment();
	withText.appendChild(doc.createElement('div'));
	withText.appendChild(doc.createTextNode('hi'));
	assert.throws(
		() => doc.appendChild(withText),
		(err) => err?.name === 'HierarchyRequestError',
	);
	assert.equal(doc.childNodes.length, 0);

	// Fragment with 1 element succeeds on empty document.
	const oneEl = doc.createDocumentFragment();
	const root = doc.createElement('html');
	oneEl.appendChild(root);
	doc.appendChild(oneEl);
	assert.equal(doc.documentElement, root);

	// Second fragment with 1 element must throw when document already has an element.
	const anotherEl = doc.createDocumentFragment();
	anotherEl.appendChild(doc.createElement('div'));
	assert.throws(
		() => doc.appendChild(anotherEl),
		(err) => err?.name === 'HierarchyRequestError',
	);
	assert.equal(doc.documentElement, root);
	assert.equal(doc.childNodes.length, 1);
});
