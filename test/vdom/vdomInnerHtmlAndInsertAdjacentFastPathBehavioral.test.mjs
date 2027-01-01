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

test('innerHTML fast-paths empty string and plain text without breaking entities, markup, or templates', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.test/');
	const div = doc.createElement('div');
	div.innerHTML = '<span>old</span>';
	assert.equal(div.childNodes.length, 1);

	div.innerHTML = '';
	assert.equal(div.childNodes.length, 0);
	assert.equal(div.textContent, '');

	div.innerHTML = 'hello plain world';
	assert.equal(div.childNodes.length, 1);
	assert.equal(div.firstChild.nodeType, 3);
	assert.equal(div.textContent, 'hello plain world');

	// Markup and HTML entities still go through the HTML parser.
	div.innerHTML = 'a &amp; b';
	assert.equal(div.textContent, 'a & b');
	div.innerHTML = '<b>bold</b>';
	assert.equal(div.children.length, 1);
	assert.equal(div.children[0].localName, 'b');

	// Template empty innerHTML clears template.content.
	const tpl = doc.createElement('template');
	tpl.innerHTML = '<p>hi</p>';
	assert.equal(tpl.content.childNodes.length, 1);
	tpl.innerHTML = '';
	assert.equal(tpl.content.childNodes.length, 0);
});

test('insertAdjacentHTML fast-paths empty string for valid positions and rejects invalid positions', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.test/');
	const parent = doc.createElement('div');
	const child = doc.createElement('span');
	parent.appendChild(child);

	child.insertAdjacentHTML('beforebegin', '');
	child.insertAdjacentHTML('afterbegin', '');
	child.insertAdjacentHTML('beforeend', '');
	child.insertAdjacentHTML('afterend', '');
	child.insertAdjacentHTML('BEFOREEND', '');
	assert.equal(parent.childNodes.length, 1);
	assert.equal(child.childNodes.length, 0);

	assert.throws(() => {
		child.insertAdjacentHTML('invalid', '');
	});
});
