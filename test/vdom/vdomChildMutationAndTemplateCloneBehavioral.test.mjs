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

test('ChildNode and ParentNode helpers prepend, append, after, replaceWith, and replaceChildren', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.test/');
	const parent = doc.createElement('div');
	const mid = doc.createElement('span');
	mid.textContent = 'mid';
	parent.appendChild(mid);

	const first = doc.createElement('b');
	first.textContent = 'first';
	parent.prepend(first, '-');
	assert.equal(parent.textContent, 'first-mid');
	assert.equal(parent.childNodes.length, 3);

	const last = doc.createElement('i');
	last.textContent = 'last';
	parent.append('+', last);
	assert.equal(parent.textContent, 'first-mid+last');
	assert.equal(parent.childNodes.length, 5);

	const inserted = doc.createElement('em');
	inserted.textContent = 'after';
	mid.after(':', inserted);
	assert.equal(parent.textContent, 'first-mid:after+last');

	const replacement = doc.createElement('u');
	replacement.textContent = 'rep';
	mid.replaceWith(replacement, '!');
	assert.equal(parent.textContent, 'first-rep!:after+last');
	assert.equal(mid.parentNode, null);

	parent.replaceChildren('only', doc.createElement('br'));
	assert.equal(parent.childNodes.length, 2);
	assert.equal(parent.textContent, 'only');
	assert.equal(parent.children.length, 1);
	assert.equal(parent.children[0].localName, 'br');
});

test('template.content supports deep cloning without mutating source template', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.test/');
	const tpl = doc.createElement('template');
	tpl.innerHTML = '<section><h2>Title</h2><p>Body</p></section>';
	assert.equal(tpl.content.childNodes.length, 1);

	const clone = tpl.content.cloneNode(true);
	assert.equal(clone.childNodes.length, 1);
	assert.notEqual(clone.firstChild, tpl.content.firstChild);

	const host = doc.createElement('div');
	host.appendChild(clone);
	assert.equal(host.querySelector('h2')?.textContent, 'Title');
	assert.equal(host.querySelector('p')?.textContent, 'Body');

	// Source template content remains intact after appending the clone.
	assert.equal(tpl.content.childNodes.length, 1);
	assert.equal(tpl.innerHTML, '<section><h2>Title</h2><p>Body</p></section>');
});
