import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/VirtualDOM.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('ParentNode.append handles empty, single, mixed, fragment, and duplicate args without observers', async () => {
	const { VirtualDocument } = await loadVdom();
	const doc = new VirtualDocument();
	const parent = doc.createElement('div');

	parent.append();
	assert.equal(parent.childNodes.length, 0);

	parent.append('solo');
	assert.equal(parent.textContent, 'solo');

	parent.textContent = '';
	const a = doc.createElement('span');
	a.id = 'a';
	const b = doc.createElement('b');
	b.id = 'b';
	const frag = doc.createDocumentFragment();
	const c = doc.createElement('em');
	c.id = 'c';
	frag.appendChild(c);

	parent.append(a, 'mid', b, frag);
	assert.deepEqual(
		parent.childNodes.map((n) => n.id || n.textContent),
		['a', 'mid', 'b', 'c'],
	);
	assert.equal(frag.childNodes.length, 0);

	parent.textContent = '';
	parent.append(a, b, a);
	assert.deepEqual(
		parent.childNodes.map((n) => n.id),
		['b', 'a'],
	);
});

test('ParentNode.append preserves single atomic childList record when MutationObserver is active', async () => {
	const { VirtualDocument, VirtualMutationObserver } = await loadVdom();
	const doc = new VirtualDocument();
	const parent = doc.createElement('div');
	const a = doc.createElement('span');
	const b = doc.createElement('span');
	const c = doc.createElement('span');

	const observer = new VirtualMutationObserver(() => {});
	observer.observe(parent, { childList: true });
	parent.append(a, b, c);
	const records = observer.takeRecords();
	observer.disconnect();

	assert.equal(records.length, 1);
	assert.equal(records[0].type, 'childList');
	assert.deepEqual(records[0].addedNodes, [a, b, c]);
});
