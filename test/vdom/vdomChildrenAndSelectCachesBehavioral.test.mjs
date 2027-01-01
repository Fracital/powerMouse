import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/vdom/VirtualDOM.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { VirtualDocument } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#children-select-w794`
);

test('element.children and childElementCount stay consistent across DOM mutations', () => {
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	assert.equal(root.childElementCount, 0);
	assert.equal(root.children.length, 0);

	const a = doc.createElement('span');
	const t = doc.createTextNode('text');
	const b = doc.createElement('p');
	const c = doc.createElement('b');

	root.appendChild(a);
	root.appendChild(t);
	root.appendChild(b);
	assert.equal(root.childElementCount, 2);
	assert.deepEqual(
		Array.from(root.children, (el) => el.localName),
		['span', 'p'],
	);

	root.insertBefore(c, b);
	assert.equal(root.childElementCount, 3);
	assert.deepEqual(
		Array.from(root.children, (el) => el.localName),
		['span', 'b', 'p'],
	);

	root.removeChild(a);
	assert.equal(root.childElementCount, 2);
	assert.deepEqual(
		Array.from(root.children, (el) => el.localName),
		['b', 'p'],
	);
});

test('select.options, value, and selectedIndex update cleanly across option mutations', () => {
	const doc = new VirtualDocument();
	const select = doc.createElement('select');
	assert.equal(select.options.length, 0);
	assert.equal(select.selectedIndex, -1);
	assert.equal(select.value, '');

	const opt1 = doc.createElement('option');
	opt1.setAttribute('value', 'one');
	opt1.textContent = 'One';
	const opt2 = doc.createElement('option');
	opt2.setAttribute('value', 'two');
	opt2.textContent = 'Two';
	const opt3 = doc.createElement('option');
	opt3.setAttribute('value', 'three');
	opt3.textContent = 'Three';

	select.appendChild(opt1);
	select.appendChild(opt2);
	assert.equal(select.options.length, 2);
	assert.equal(select.selectedIndex, 0);
	assert.equal(select.value, 'one');

	select.value = 'two';
	assert.equal(select.selectedIndex, 1);
	assert.equal(select.value, 'two');

	select.appendChild(opt3);
	assert.equal(select.options.length, 3);
	select.selectedIndex = 2;
	assert.equal(select.value, 'three');

	select.removeChild(opt3);
	assert.equal(select.options.length, 2);
	select.value = 'one';
	assert.equal(select.value, 'one');
	assert.equal(select.selectedIndex, 0);
});
