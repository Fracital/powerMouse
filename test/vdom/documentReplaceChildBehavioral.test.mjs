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

test('Document.replaceChild replaces documentElement cleanly without HierarchyRequestError', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const oldRoot = doc.createElement('html');
	const newRoot = doc.createElement('div');
	doc.appendChild(oldRoot);

	const removed = doc.replaceChild(newRoot, oldRoot);
	assert.equal(removed, oldRoot);
	assert.equal(doc.documentElement, newRoot);
	assert.equal(doc.childNodes.length, 1);

	// Replacing with a single-element DocumentFragment also succeeds.
	const frag = doc.createDocumentFragment();
	const fragRoot = doc.createElement('section');
	frag.appendChild(fragRoot);
	doc.replaceChild(frag, newRoot);
	assert.equal(doc.documentElement, fragRoot);
	assert.equal(doc.childNodes.length, 1);

	// Replacing a comment with an element when document already has an element still throws.
	const comment = doc.createComment('c');
	doc.appendChild(comment);
	assert.throws(
		() => doc.replaceChild(doc.createElement('p'), comment),
		(err) => err?.name === 'HierarchyRequestError',
	);
	assert.equal(doc.documentElement, fragRoot);

	// documentElement.replaceWith(newRoot) also succeeds.
	const altRoot = doc.createElement('article');
	doc.documentElement.replaceWith(altRoot);
	assert.equal(doc.documentElement, altRoot);

	// replaceChild(det, det) on a non-child throws NotFoundError.
	const det = doc.createElement('span');
	assert.throws(
		() => altRoot.replaceChild(det, det),
		(err) => err?.name === 'NotFoundError',
	);
});
