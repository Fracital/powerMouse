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

test('DocumentFragment.getElementById finds first match in tree order and returns null on miss/empty', async () => {
	const { VirtualDocument } = await loadVdom();
	const doc = new VirtualDocument();
	const frag = doc.createDocumentFragment();

	assert.equal(frag.getElementById(''), null);
	assert.equal(frag.getElementById('missing'), null);

	const outer = doc.createElement('div');
	outer.id = 'outer';
	const firstDup = doc.createElement('span');
	firstDup.id = 'dup';
	const secondDup = doc.createElement('em');
	secondDup.id = 'dup';
	outer.appendChild(firstDup);
	frag.appendChild(outer);
	frag.appendChild(secondDup);

	assert.equal(frag.getElementById('outer'), outer);
	assert.equal(frag.getElementById('dup'), firstDup);
	assert.equal(frag.getElementById('missing'), null);
});
