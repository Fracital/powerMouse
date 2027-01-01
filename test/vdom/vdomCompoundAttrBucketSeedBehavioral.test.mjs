import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVDOM() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('compound selectors use _attrQueryCache bucket for both querySelector and querySelectorAll', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const main = doc.createElement('main');
	doc.appendChild(main);

	const expected = [];
	for (let i = 0; i < 60; i++) {
		const el = doc.createElement('div');
		el.setAttribute('class', i % 2 === 0 ? 'cell even' : 'cell');
		el.setAttribute('data-h', String(i % 10));
		main.appendChild(el);
		if (i % 10 === 0 && i % 2 === 0) expected.push(el);
	}

	// Seed _attrQueryCache and _classQueryCache.
	assert.equal(doc.querySelectorAll('[data-h="0"]').length, 6);
	assert.equal(doc._attrQueryCache.has('data-h\u00000'), true);
	assert.equal(doc.querySelectorAll('.cell').length, 60);

	const all = doc.querySelectorAll('.cell[data-h="0"]');
	assert.equal(all.length, expected.length);
	assert.equal(
		all.every((el, i) => el === expected[i]),
		true,
	);
	assert.equal(doc.querySelector('.cell.even[data-h="0"]'), expected[0]);
	assert.equal(doc.querySelector('.missing[data-h="0"]'), null);

	// Cache invalidation propagates to compound queries.
	expected[0].removeAttribute('data-h');
	const after = doc.querySelectorAll('.cell[data-h="0"]');
	assert.equal(after.length, expected.length - 1);
	assert.equal(doc.querySelector('.cell.even[data-h="0"]'), expected[1]);
});
