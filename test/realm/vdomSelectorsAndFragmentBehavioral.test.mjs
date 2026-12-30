import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualDOM querySelector/querySelectorAll and innerHTML/textContent round-trip accurately', async () => {
	const { VirtualDocument } = await loadModules();
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	root.innerHTML =
		'<section id="s1"><p class="item active" data-k="v1">One</p><p class="item" data-k="v2">Two</p></section>';
	doc.appendChild(root);

	assert.equal(root.querySelector('#s1 > p.active')?.textContent, 'One');
	assert.equal(root.querySelector('[data-k="v2"]')?.textContent, 'Two');
	assert.equal(root.querySelectorAll('p.item').length, 2);
	assert.equal(root.querySelector('.nonexistent'), null);

	root.textContent = '<b>literal</b>';
	assert.equal(root.childNodes.length, 1);
	assert.equal(root.textContent, '<b>literal</b>');
	assert.ok(root.innerHTML.includes('&lt;b&gt;'));
});

test('VirtualDOM DocumentFragment moves children into target and empties fragment', async () => {
	const { VirtualDocument } = await loadModules();
	const doc = new VirtualDocument();
	const frag = doc.createDocumentFragment();
	const a = doc.createElement('span');
	const b = doc.createElement('em');
	frag.appendChild(a);
	frag.appendChild(b);

	assert.equal(frag.childNodes.length, 2);
	const host = doc.createElement('div');
	host.appendChild(frag);
	assert.equal(frag.childNodes.length, 0);
	assert.equal(host.childNodes.length, 2);
	assert.equal(host.firstChild, a);
	assert.equal(host.lastChild, b);
	assert.equal(a.parentNode, host);
});
