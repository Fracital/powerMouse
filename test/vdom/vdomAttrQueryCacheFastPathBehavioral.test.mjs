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

test('element-scoped attribute querySelectorAll populates _attrQueryCache and invalidates on set/removeAttribute', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const body = doc.createElement('body');
	const main = doc.createElement('main');
	const aside = doc.createElement('aside');
	body.appendChild(main);
	body.appendChild(aside);
	doc.appendChild(body);

	const a = doc.createElement('div');
	a.setAttribute('data-h', '1');
	const b = doc.createElement('span');
	b.setAttribute('data-h', '1');
	const c = doc.createElement('div');
	c.setAttribute('data-h', '2');
	const out = doc.createElement('div');
	out.setAttribute('data-h', '1');
	main.appendChild(a);
	main.appendChild(b);
	main.appendChild(c);
	aside.appendChild(out);

	// First call from element root populates doc._attrQueryCache.
	const r1 = main.querySelectorAll('[data-h="1"]');
	assert.equal(r1.length, 2);
	assert.equal(r1[0], a);
	assert.equal(r1[1], b);
	assert.equal(doc._attrQueryCache.has('data-h\u00001'), true);

	// Subsequent call hits cache and excludes outside element.
	const r2 = main.querySelectorAll('div[data-h="1"]');
	assert.equal(r2.length, 1);
	assert.equal(r2[0], a);

	// Mutation invalidates cache cleanly.
	c.setAttribute('data-h', '1');
	const r3 = main.querySelectorAll('[data-h="1"]');
	assert.equal(r3.length, 3);
	assert.equal(r3[2], c);

	b.removeAttribute('data-h');
	const r4 = main.querySelectorAll('[data-h="1"]');
	assert.equal(r4.length, 2);
	assert.equal(r4[0], a);
	assert.equal(r4[1], c);
});
