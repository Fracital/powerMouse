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

test('VirtualDOM tree mutations handle append, prepend, replaceChild, cloneNode, and contains', async () => {
	const { VirtualDocument } = await loadModules();
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	doc.appendChild(root);

	const a = doc.createElement('span');
	const b = doc.createElement('b');
	const c = doc.createElement('i');

	root.append(a, 'txt');
	root.prepend(b);
	assert.deepEqual(
		Array.from(root.childNodes, (n) => n.nodeName),
		['B', 'SPAN', '#text'],
	);

	// Contains invariants.
	assert.equal(root.contains(root), true);
	assert.equal(root.contains(a), true);
	assert.equal(root.contains(c), false);
	assert.equal(root.contains(null), false);

	// Self-insertion into descendant throws HierarchyRequestError.
	assert.throws(
		() => {
			a.appendChild(root);
		},
		{ name: 'HierarchyRequestError' },
	);

	// cloneNode shallow vs deep independence.
	root.setAttribute('data-k', '1');
	const shallow = root.cloneNode(false);
	assert.equal(shallow.getAttribute('data-k'), '1');
	assert.equal(shallow.childNodes.length, 0);

	const deep = root.cloneNode(true);
	assert.equal(deep.childNodes.length, 3);
	deep.firstChild.setAttribute('data-x', 'y');
	assert.equal(b.getAttribute('data-x'), null);

	root.replaceChild(c, a);
	assert.equal(a.parentNode, null);
	assert.equal(c.parentNode, root);
	root.removeChild(b);
	assert.equal(b.parentNode, null);
	assert.deepEqual(
		Array.from(root.childNodes, (n) => n.nodeName),
		['I', '#text'],
	);
});

test('VirtualDOM classList, dataset, and style mutate attributes cleanly', async () => {
	const { VirtualDocument } = await loadModules();
	const doc = new VirtualDocument();
	const el = doc.createElement('div');

	el.classList.add('foo', 'bar');
	assert.equal(el.classList.contains('foo'), true);
	assert.equal(el.classList.toggle('foo'), false);
	assert.equal(el.classList.contains('foo'), false);
	assert.equal(el.classList.replace('bar', 'baz'), true);
	assert.equal(el.classList.contains('baz'), true);
	assert.throws(() => el.classList.add(''), { name: 'SyntaxError' });
	assert.throws(() => el.classList.add('a b'), {
		name: 'InvalidCharacterError',
	});

	el.dataset.userId = '42';
	assert.equal(el.getAttribute('data-user-id'), '42');
	assert.equal(el.dataset.userId, '42');
	delete el.dataset.userId;
	assert.equal(el.getAttribute('data-user-id'), null);

	el.style.setProperty('color', 'red', 'important');
	assert.equal(el.style.getPropertyValue('color'), 'red');
	assert.equal(el.style.getPropertyPriority('color'), 'important');
	el.style.removeProperty('color');
	assert.equal(el.style.getPropertyValue('color'), '');
});
