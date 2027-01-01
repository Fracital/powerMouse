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

test('querySelector reuses _selectorResultCache and caches single matches and misses for combinators and structural pseudos', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const main = doc.createElement('main');
	doc.appendChild(main);

	const c1 = doc.createElement('article');
	c1.setAttribute('class', 'card');
	const s1 = doc.createElement('span');
	s1.setAttribute('class', 'idle');
	c1.appendChild(s1);

	const c2 = doc.createElement('article');
	c2.setAttribute('class', 'card featured');
	const s2 = doc.createElement('span');
	s2.setAttribute('class', 'active');
	c2.appendChild(s2);

	main.appendChild(c1);
	main.appendChild(c2);

	// Cache hits and misses (null) work for combinators, :is/:where, and structural pseudos.
	assert.equal(main.querySelector('article > span.active'), s2);
	assert.equal(main.querySelector('article > span.missing'), null);
	assert.equal(main.querySelector('article:has(.active)'), c2);
	assert.equal(main.querySelector('article:last-child'), c2);
	assert.equal(main.querySelector(':where(.featured, .active)'), c2);

	// Reuses _selectorResultCache populated by querySelectorAll.
	assert.equal(main.querySelectorAll('article:not(.featured)').length, 1);
	assert.equal(main.querySelector('article:not(.featured)'), c1);

	// Class mutation invalidates cached hit and cached miss.
	s1.setAttribute('class', 'active');
	assert.equal(main.querySelector('article > span.active'), s1);
	assert.equal(main.querySelector('article:has(.active)'), c1);

	s1.setAttribute('class', 'missing');
	assert.equal(main.querySelector('article > span.missing'), s1);

	// DOM mutation invalidates :last-child.
	const c3 = doc.createElement('article');
	main.appendChild(c3);
	assert.equal(main.querySelector('article:last-child'), c3);
});
