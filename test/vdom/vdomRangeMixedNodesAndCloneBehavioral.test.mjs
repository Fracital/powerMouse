import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { VirtualRange } from './src/vdom/mdnDomCore.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('VirtualRange computes commonAncestorContainer, cloneRange, and toString across mixed nodes (P105)', async () => {
	const { VirtualDocument, VirtualRange } = await loadModules();
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	const p1 = doc.createElement('p');
	const t1 = doc.createTextNode('Hello ');
	const em = doc.createElement('em');
	const t2 = doc.createTextNode('bold');
	const p2 = doc.createElement('p');
	const t3 = doc.createTextNode(' world!');

	p1.appendChild(t1);
	em.appendChild(t2);
	p1.appendChild(em);
	p2.appendChild(t3);
	root.appendChild(p1);
	root.appendChild(p2);

	const range = new VirtualRange(doc);
	range.setStart(t1, 2);
	range.setEnd(t3, 6);

	assert.equal(range.collapsed, false);
	assert.equal(range.commonAncestorContainer, root);
	assert.equal(range.toString(), 'llo bold world');

	const cloned = range.cloneRange();
	assert.notEqual(cloned, range);
	assert.equal(cloned.startContainer, t1);
	assert.equal(cloned.startOffset, 2);
	assert.equal(cloned.endContainer, t3);
	assert.equal(cloned.endOffset, 6);
	assert.equal(cloned.commonAncestorContainer, root);
	assert.equal(cloned.toString(), 'llo bold world');

	// Mutating original range must not affect the clone.
	range.setStart(t2, 1);
	range.setEnd(t2, 3);
	assert.equal(range.commonAncestorContainer, t2);
	assert.equal(range.toString(), 'ol');
	assert.equal(cloned.toString(), 'llo bold world');

	range.collapse(true);
	assert.equal(range.collapsed, true);
	assert.equal(range.toString(), '');
});

test('VirtualRange setStart and setEnd handle element boundary offsets and same-node collapse', async () => {
	const { VirtualDocument, VirtualRange } = await loadModules();
	const doc = new VirtualDocument();
	const box = doc.createElement('section');
	const a = doc.createElement('span');
	a.appendChild(doc.createTextNode('one'));
	const b = doc.createElement('span');
	b.appendChild(doc.createTextNode('two'));
	const c = doc.createElement('span');
	c.appendChild(doc.createTextNode('three'));
	box.appendChild(a);
	box.appendChild(b);
	box.appendChild(c);

	const range = new VirtualRange(doc);
	range.setStart(box, 0);
	range.setEnd(box, 2);
	assert.equal(range.commonAncestorContainer, box);
	assert.equal(range.toString(), 'onetwo');

	range.setStart(box, 2);
	assert.equal(range.collapsed, true);
	assert.equal(range.toString(), '');

	// Setting end before start collapses start to end per DOM Range spec.
	range.setEnd(box, 1);
	assert.equal(range.startOffset, 1);
	assert.equal(range.endOffset, 1);
	assert.equal(range.collapsed, true);
});
