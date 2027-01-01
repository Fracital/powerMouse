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

test('structural and logical pseudo qsa results cache safely and invalidate on DOM/class/attr mutations while skipping dynamic pseudos', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const main = doc.createElement('main');
	doc.appendChild(main);

	const c1 = doc.createElement('article');
	c1.setAttribute('class', 'card featured');
	const s1 = doc.createElement('span');
	s1.setAttribute('class', 'active');
	s1.setAttribute('data-flag', '1');
	c1.appendChild(s1);

	const c2 = doc.createElement('article');
	c2.setAttribute('class', 'card');
	const s2 = doc.createElement('span');
	c2.setAttribute('class', 'idle');
	c2.appendChild(s2);

	main.appendChild(c1);
	main.appendChild(c2);

	assert.equal(main.querySelectorAll('article:has(.active)').length, 1);
	assert.equal(main.querySelectorAll('article:has(.active)')[0], c1);
	assert.equal(main.querySelectorAll('article:not(.featured)').length, 1);
	assert.equal(main.querySelectorAll('article:not(.featured)')[0], c2);
	assert.equal(main.querySelectorAll('article:nth-child(2n)').length, 1);
	assert.equal(main.querySelectorAll('article:first-child')[0], c1);
	assert.equal(main.querySelectorAll('article:last-child')[0], c2);
	assert.equal(main.querySelectorAll('article:has([data-flag="1"])').length, 1);

	// Class mutation invalidates :has() and :not() caches.
	s2.setAttribute('class', 'active');
	assert.equal(main.querySelectorAll('article:has(.active)').length, 2);
	c2.setAttribute('class', 'card featured');
	assert.equal(main.querySelectorAll('article:not(.featured)').length, 0);

	// Nested attribute mutation invalidates :has([data-flag="1"]).
	s1.setAttribute('data-flag', '0');
	assert.equal(main.querySelectorAll('article:has([data-flag="1"])').length, 0);

	// DOM mutation invalidates :first-child / :last-child / :nth-child.
	const c3 = doc.createElement('article');
	main.appendChild(c3);
	assert.equal(main.querySelectorAll('article:last-child')[0], c3);

	// :empty is excluded because text node appends do not bump element selector versions.
	const emptyEl = doc.createElement('div');
	main.appendChild(emptyEl);
	assert.equal(main.querySelectorAll('div:empty').length, 1);
	emptyEl.appendChild(doc.createTextNode('hello'));
	assert.equal(main.querySelectorAll('div:empty').length, 0);
});
