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

test('VirtualDocument lookups and pseudo-class selectors match accurately', async () => {
	const { VirtualDocument } = await loadModules();
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	root.innerHTML =
		'<ul id="list"><li class="a">1</li><li class="b">2</li><li class="a b">3</li></ul>';
	doc.appendChild(root);

	assert.equal(doc.getElementById('list')?.localName, 'ul');
	assert.equal(doc.getElementById('missing'), null);
	assert.equal(root.getElementsByTagName('li').length, 3);
	assert.equal(root.getElementsByClassName('a b').length, 1);

	assert.equal(root.querySelector('li:first-child')?.textContent, '1');
	assert.equal(root.querySelector('li:last-child')?.textContent, '3');
	assert.equal(root.querySelectorAll('li:not(.b)').length, 1);
});
