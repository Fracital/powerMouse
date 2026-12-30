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

test('VirtualDOM element traversal skips text and comment nodes', async () => {
	const { VirtualDocument } = await loadModules();
	const doc = new VirtualDocument();
	const parent = doc.createElement('div');
	const t1 = doc.createTextNode('lead');
	const a = doc.createElement('a');
	const c1 = doc.createComment('note');
	const b = doc.createElement('b');
	const t2 = doc.createTextNode('tail');
	parent.append(t1, a, c1, b, t2);

	assert.equal(parent.children.length, 2);
	assert.equal(parent.firstElementChild, a);
	assert.equal(parent.lastElementChild, b);
	assert.equal(a.nextElementSibling, b);
	assert.equal(b.previousElementSibling, a);
	assert.equal(a.previousElementSibling, null);
	assert.equal(b.nextElementSibling, null);
});

test('VirtualDOM classList, dataset, and attribute helpers round-trip cleanly', async () => {
	const { VirtualDocument } = await loadModules();
	const doc = new VirtualDocument();
	const el = doc.createElement('div');

	el.classList.add('one', 'two');
	assert.equal(el.classList.contains('one'), true);
	el.classList.remove('one');
	assert.equal(el.classList.contains('one'), false);
	assert.equal(el.classList.toggle('three', true), true);
	assert.equal(el.classList.toggle('three', false), false);
	assert.equal(el.classList.replace('two', 'four'), true);
	assert.equal(el.classList.replace('missing', 'five'), false);
	assert.equal(el.getAttribute('class'), 'four');

	el.dataset.firstName = 'Ada';
	assert.equal(el.getAttribute('data-first-name'), 'Ada');
	assert.equal(el.hasAttribute('data-first-name'), true);
	delete el.dataset.firstName;
	assert.equal(el.hasAttribute('data-first-name'), false);
});
