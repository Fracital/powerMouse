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

test('multi-class qsa caches in _selectorResultCache and invalidates on class and child mutations for connected and detached roots', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const main = doc.createElement('main');
	doc.appendChild(main);

	const a = doc.createElement('article');
	a.setAttribute('class', 'card featured');
	const b = doc.createElement('article');
	b.setAttribute('class', 'card');
	main.appendChild(a);
	main.appendChild(b);

	assert.equal(main.querySelectorAll('.card.featured').length, 1);
	assert.equal(main.querySelectorAll('.card.featured')[0], a);
	assert.equal(main.querySelectorAll('.card.missing').length, 0);

	// Class mutation invalidates connected cache.
	b.setAttribute('class', 'card featured');
	assert.equal(main.querySelectorAll('.card.featured').length, 2);

	// Child mutation invalidates connected cache.
	const c = doc.createElement('div');
	c.setAttribute('class', 'card featured');
	main.appendChild(c);
	assert.equal(main.querySelectorAll('.card.featured').length, 3);

	// Detached root caches and invalidates cleanly.
	const det = doc.createElement('section');
	const d1 = doc.createElement('div');
	d1.setAttribute('class', 'card featured');
	const d2 = doc.createElement('div');
	d2.setAttribute('class', 'card');
	det.appendChild(d1);
	det.appendChild(d2);
	assert.equal(det.querySelectorAll('.card.featured').length, 1);
	assert.equal(det.querySelectorAll('.card.missing').length, 0);
	d2.setAttribute('class', 'card featured');
	assert.equal(det.querySelectorAll('.card.featured').length, 2);
	const d3 = doc.createElement('div');
	d3.setAttribute('class', 'card featured');
	det.appendChild(d3);
	assert.equal(det.querySelectorAll('.card.featured').length, 3);
});
