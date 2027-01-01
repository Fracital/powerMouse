import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const built = await esbuild.build({
		stdin: {
			contents: `export { VirtualDocument } from './src/vdom/VirtualDOM.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

const DISCONNECTED = 1;
const PRECEDING = 2;
const FOLLOWING = 4;
const CONTAINS = 8;
const CONTAINED_BY = 16;
const IMPLEMENTATION_SPECIFIC = 32;

test('compareDocumentPosition covers self, ancestor, descendant, sibling, cousin, and disconnected nodes', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.test/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	const first = doc.createElement('div');
	const second = doc.createElement('div');
	const firstChild = doc.createElement('span');
	const secondChild = doc.createElement('em');
	const detached = doc.createElement('p');

	first.appendChild(firstChild);
	second.appendChild(secondChild);
	body.appendChild(first);
	body.appendChild(second);
	html.appendChild(body);
	doc.appendChild(html);

	// Self
	assert.equal(first.compareDocumentPosition(first), 0);
	assert.equal(doc.compareDocumentPosition(doc), 0);

	// Ancestor / descendant
	assert.equal(
		body.compareDocumentPosition(firstChild),
		CONTAINED_BY | FOLLOWING,
	);
	assert.equal(firstChild.compareDocumentPosition(body), CONTAINS | PRECEDING);
	assert.equal(doc.compareDocumentPosition(html), CONTAINED_BY | FOLLOWING);
	assert.equal(html.compareDocumentPosition(doc), CONTAINS | PRECEDING);

	// Siblings
	assert.equal(first.compareDocumentPosition(second), FOLLOWING);
	assert.equal(second.compareDocumentPosition(first), PRECEDING);

	// Cousins across subtrees
	assert.equal(firstChild.compareDocumentPosition(secondChild), FOLLOWING);
	assert.equal(secondChild.compareDocumentPosition(firstChild), PRECEDING);

	// Disconnected nodes in same doc
	const d1 = first.compareDocumentPosition(detached);
	const d2 = detached.compareDocumentPosition(first);
	assert.ok((d1 & DISCONNECTED) !== 0);
	assert.ok((d1 & IMPLEMENTATION_SPECIFIC) !== 0);
	assert.ok((d2 & DISCONNECTED) !== 0);
	assert.ok((d2 & IMPLEMENTATION_SPECIFIC) !== 0);
	assert.notEqual(d1 & (PRECEDING | FOLLOWING), d2 & (PRECEDING | FOLLOWING));

	// Cross-document disconnected nodes
	const otherDoc = new VirtualDocument('https://other.test/');
	const otherEl = otherDoc.createElement('div');
	const xd = first.compareDocumentPosition(otherEl);
	assert.ok((xd & DISCONNECTED) !== 0);
	assert.ok((xd & IMPLEMENTATION_SPECIFIC) !== 0);

	// Null / non-node
	const np = first.compareDocumentPosition(null);
	assert.ok((np & DISCONNECTED) !== 0);
});
