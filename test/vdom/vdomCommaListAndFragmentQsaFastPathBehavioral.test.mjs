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

test('comma-separated selector lists union cached lists in document order and ShadowRoot/DocumentFragment reuse selector caches', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const main = doc.createElement('main');
	doc.appendChild(main);

	const card = doc.createElement('article');
	card.setAttribute('class', 'card active');
	const h2 = doc.createElement('h2');
	const span = doc.createElement('span');
	span.setAttribute('class', 'active target');
	card.appendChild(h2);
	card.appendChild(span);
	main.appendChild(card);

	// Deduplicated and in document order.
	const list = main.querySelectorAll('.card, .active');
	assert.equal(list.length, 2);
	assert.equal(list[0], card);
	assert.equal(list[1], span);
	assert.equal(main.querySelector('h2, span.target'), h2);
	assert.equal(main.querySelector('span.missing, h2'), h2);

	// Class mutation invalidates comma-list cache.
	span.setAttribute('class', 'idle');
	assert.equal(main.querySelectorAll('.card, .active').length, 1);

	// DocumentFragment caches and invalidates cleanly.
	const frag = doc.createDocumentFragment();
	const fa = doc.createElement('div');
	fa.setAttribute('class', 'card');
	const fb = doc.createElement('span');
	fb.setAttribute('class', 'active');
	frag.appendChild(fa);
	frag.appendChild(fb);
	assert.equal(frag.querySelectorAll('.card, .active').length, 2);
	assert.equal(frag.querySelector('.active'), fb);
	const fc = doc.createElement('p');
	fc.setAttribute('class', 'active');
	frag.appendChild(fc);
	assert.equal(frag.querySelectorAll('.card, .active').length, 3);

	// ShadowRoot caches and invalidates cleanly.
	const host = doc.createElement('div');
	const sr = host.attachShadow({ mode: 'open' });
	const sa = doc.createElement('h2');
	const sb = doc.createElement('span');
	sb.setAttribute('class', 'target');
	sr.appendChild(sa);
	sr.appendChild(sb);
	assert.equal(sr.querySelectorAll('h2, span').length, 2);
	assert.equal(sr.querySelector('span.target'), sb);
	sb.setAttribute('class', 'other');
	assert.equal(sr.querySelector('span.target'), null);
	const sc = doc.createElement('span');
	sr.appendChild(sc);
	assert.equal(sr.querySelectorAll('h2, span').length, 3);
});
