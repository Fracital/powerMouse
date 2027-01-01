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

test('querySelector populates _attrQueryCache for both doc and element roots and invalidates on mutation', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const body = doc.createElement('body');
	const main = doc.createElement('main');
	const aside = doc.createElement('aside');
	body.appendChild(main);
	body.appendChild(aside);
	doc.appendChild(body);

	const out = doc.createElement('div');
	out.setAttribute('data-k', 'hit');
	const first = doc.createElement('span');
	first.setAttribute('data-k', 'hit');
	aside.appendChild(out);
	main.appendChild(first);

	assert.equal(main.querySelector('[data-k="hit"]'), first);
	assert.equal(doc._attrQueryCache.has('data-k\u0000hit'), true);
	assert.equal(doc.querySelector('[data-k="hit"]'), first);
	assert.equal(aside.querySelector('[data-k="hit"]'), out);
	assert.equal(main.querySelector('div[data-k="hit"]'), null);

	first.removeAttribute('data-k');
	assert.equal(main.querySelector('[data-k="hit"]'), null);
	assert.equal(doc.querySelector('[data-k="hit"]'), out);
});
