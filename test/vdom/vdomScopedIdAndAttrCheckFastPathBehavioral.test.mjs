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

test('DocumentFragment.getElementById finds first matching id, ignores text nodes, and invalidates on mutation', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const frag = doc.createDocumentFragment();
	frag.appendChild(doc.createTextNode('hello'));
	const a = doc.createElement('div');
	a.setAttribute('id', 'dup');
	const b = doc.createElement('span');
	b.setAttribute('id', 'dup');
	const c = doc.createElement('p');
	c.setAttribute('id', 'unique');
	a.appendChild(b);
	frag.appendChild(a);
	frag.appendChild(c);

	assert.equal(frag.getElementById(''), null);
	assert.equal(frag.getElementById('dup'), a);
	assert.equal(frag.getElementById('unique'), c);
	assert.equal(frag.getElementById('missing'), null);

	a.removeAttribute('id');
	assert.equal(frag.getElementById('dup'), b);
	c.setAttribute('id', 'renamed');
	assert.equal(frag.getElementById('unique'), null);
	assert.equal(frag.getElementById('renamed'), c);
});
