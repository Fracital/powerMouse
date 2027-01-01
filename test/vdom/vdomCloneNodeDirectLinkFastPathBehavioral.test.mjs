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
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

function assertLinks(parent) {
	const kids = parent.childNodes;
	for (let i = 0; i < kids.length; i++) {
		const child = kids[i];
		assert.equal(child.parentNode, parent);
		assert.equal(child._childIndex, i);
		assert.equal(child.previousSibling, i > 0 ? kids[i - 1] : null);
		assert.equal(child.nextSibling, i + 1 < kids.length ? kids[i + 1] : null);
		if (child.childNodes.length > 0) assertLinks(child);
	}
}

test('cloneNode(true) direct-links children and clonable shadow roots with exact sibling/parent/index pointers', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const main = doc.createElement('main');
	doc.appendChild(main);

	for (let i = 0; i < 40; i++) {
		const card = doc.createElement('article');
		card.setAttribute('class', i % 5 === 0 ? 'card featured' : 'card');
		card.setAttribute('data-i', String(i));
		const title = doc.createElement('h2');
		title.textContent = `Title ${i}`;
		const link = doc.createElement('a');
		link.setAttribute('href', `/p/${i}`);
		link.textContent = 'Read';
		card.appendChild(title);
		card.appendChild(doc.createTextNode(' '));
		card.appendChild(link);
		main.appendChild(card);
	}

	const cloned = main.cloneNode(true);
	assert.equal(cloned.parentNode, null);
	assert.equal(cloned.isConnected, false);
	assert.equal(cloned.outerHTML, main.outerHTML);
	assertLinks(cloned);

	// Mutating the clone after cloning updates links cleanly without affecting the original.
	const first = cloned.firstChild;
	const last = cloned.lastChild;
	cloned.removeChild(first);
	assert.equal(cloned.childNodes.length, 39);
	assert.equal(cloned.lastChild, last);
	assertLinks(cloned);
	assert.equal(main.childNodes.length, 40);

	// Clonable shadow root children are direct-linked as well.
	const host = doc.createElement('div');
	const sr = host.attachShadow({ mode: 'open', clonable: true });
	const s1 = doc.createElement('span');
	s1.textContent = 'one';
	const s2 = doc.createElement('span');
	s2.textContent = 'two';
	sr.appendChild(s1);
	sr.appendChild(s2);

	const hostClone = host.cloneNode(true);
	assert.ok(hostClone.shadowRoot);
	assert.equal(hostClone.shadowRoot.childNodes.length, 2);
	assert.equal(hostClone.shadowRoot.firstChild.textContent, 'one');
	assert.equal(hostClone.shadowRoot.lastChild.textContent, 'two');
	assertLinks(hostClone.shadowRoot);
});
