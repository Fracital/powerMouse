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

test('single-subject :is and :where with simple tag/class args union cached lists in document order', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const main = doc.createElement('main');
	doc.appendChild(main);

	const card = doc.createElement('article');
	card.setAttribute('class', 'card active');
	const h2 = doc.createElement('h2');
	const span = doc.createElement('span');
	span.setAttribute('class', 'active');
	card.appendChild(h2);
	card.appendChild(span);
	main.appendChild(card);

	// Deduplicated and in document order: card precedes span.
	const w = main.querySelectorAll(':where(.card, .active)');
	assert.equal(w.length, 2);
	assert.equal(w[0], card);
	assert.equal(w[1], span);

	// Tag union in document order: h2 precedes span.
	const t = main.querySelectorAll(':is(span, h2)');
	assert.equal(t.length, 2);
	assert.equal(t[0], h2);
	assert.equal(t[1], span);

	// Class mutation invalidates cache.
	span.setAttribute('class', 'idle');
	const w2 = main.querySelectorAll(':where(.card, .active)');
	assert.equal(w2.length, 1);
	assert.equal(w2[0], card);

	// Detached subtree works too.
	const det = doc.createElement('section');
	const d1 = doc.createElement('h2');
	const d2 = doc.createElement('span');
	det.appendChild(d1);
	det.appendChild(d2);
	const dt = det.querySelectorAll(':is(span, h2)');
	assert.equal(dt.length, 2);
	assert.equal(dt[0], d1);
	assert.equal(dt[1], d2);

	// DOM mutation invalidates detached cache.
	const d3 = doc.createElement('h2');
	det.appendChild(d3);
	assert.equal(det.querySelectorAll(':is(span, h2)').length, 3);
});
