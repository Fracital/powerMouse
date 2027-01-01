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
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#select-optgroup-w796`
);

function buildSelectWithOptgroups(doc) {
	const select = doc.createElement('select');
	const g1 = doc.createElement('optgroup');
	g1.setAttribute('label', 'Group 1');
	const o1 = doc.createElement('option');
	o1.setAttribute('value', 'a');
	o1.textContent = 'Alpha';
	const o2 = doc.createElement('option');
	o2.setAttribute('value', 'b');
	o2.textContent = 'Beta';
	g1.appendChild(o1);
	g1.appendChild(o2);

	const g2 = doc.createElement('optgroup');
	g2.setAttribute('label', 'Group 2');
	const o3 = doc.createElement('option');
	o3.setAttribute('value', 'c');
	o3.textContent = 'Gamma';
	g2.appendChild(o3);

	select.appendChild(g1);
	select.appendChild(g2);
	return { select, g1, g2, o1, o2, o3 };
}

test('detached and connected select elements handle options, selectedIndex, and value inside optgroup', () => {
	const doc = new VirtualDocument();
	const { select, g2, o3 } = buildSelectWithOptgroups(doc);

	assert.equal(select.options.length, 3);
	assert.deepEqual(
		Array.from(select.options, (el) => el.value),
		['a', 'b', 'c'],
	);
	assert.equal(select.selectedIndex, 0);
	assert.equal(select.value, 'a');

	select.value = 'c';
	assert.equal(select.selectedIndex, 2);
	assert.equal(select.value, 'c');

	const body = doc.createElement('body');
	doc.appendChild(body);
	body.appendChild(select);
	assert.equal(select.options.length, 3);
	assert.equal(select.selectedIndex, 2);
	assert.equal(select.value, 'c');

	g2.removeChild(o3);
	assert.equal(select.options.length, 2);
	assert.equal(select.selectedIndex, 0);
	assert.equal(select.value, 'a');

	select.selectedIndex = 1;
	assert.equal(select.value, 'b');

	select.removeChild(g2);
	assert.equal(select.options.length, 2);
	assert.equal(select.value, 'b');
});
