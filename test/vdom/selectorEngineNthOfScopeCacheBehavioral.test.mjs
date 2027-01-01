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

test('nth-child and nth-last-child with non-:scope of-selector cache accurately under element querySelectorAll', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const main = doc.createElement('main');
	doc.appendChild(main);

	const cards = [];
	for (let i = 0; i < 12; i++) {
		const el = doc.createElement(i % 3 === 0 ? 'div' : 'article');
		el.setAttribute('data-i', String(i));
		if (i % 2 === 0) {
			el.setAttribute('class', 'card');
			cards.push(el);
		} else {
			el.setAttribute('class', 'other');
		}
		main.appendChild(el);
	}

	const oddByDoc = doc.querySelectorAll(':nth-child(2n+1 of .card)');
	const oddByMain = main.querySelectorAll(':nth-child(2n+1 of .card)');
	assert.deepEqual(
		Array.from(oddByMain),
		cards.filter((_, idx) => idx % 2 === 0),
	);
	assert.deepEqual(Array.from(oddByMain), Array.from(oddByDoc));

	const lastByDoc = doc.querySelectorAll(':nth-last-child(1 of .card)');
	const lastByMain = main.querySelectorAll(':nth-last-child(1 of .card)');
	assert.deepEqual(Array.from(lastByMain), [cards[cards.length - 1]]);
	assert.deepEqual(Array.from(lastByMain), Array.from(lastByDoc));
});

test('nth-child and nth-last-child with :scope in of-selector preserve per-scopeRoot semantics', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const wrapper = doc.createElement('section');
	const a = doc.createElement('div');
	a.setAttribute('class', 'item');
	a.setAttribute('id', 'a');
	const b = doc.createElement('div');
	b.setAttribute('class', 'item');
	b.setAttribute('id', 'b');
	wrapper.appendChild(a);
	wrapper.appendChild(b);
	doc.appendChild(wrapper);

	const fromWrapper = wrapper.querySelectorAll(
		':nth-child(1 of :scope > .item)',
	);
	assert.deepEqual(Array.from(fromWrapper), [a]);

	const fromWrapperLast = wrapper.querySelectorAll(
		':nth-last-child(1 of :scope > .item)',
	);
	assert.deepEqual(Array.from(fromWrapperLast), [b]);

	// Nested :is(:scope > .item) inside of-selector must also bypass the unscoped cache.
	const nestedScope = wrapper.querySelectorAll(
		':nth-child(2 of :is(:scope > .item))',
	);
	assert.deepEqual(Array.from(nestedScope), [b]);

	// Unmatched scopeRoot must not reuse wrapper's filtered sibling map.
	const other = doc.createElement('section');
	const fromOther = other.querySelectorAll(':nth-child(1 of :scope > .item)');
	assert.deepEqual(Array.from(fromOther), []);

	// Matching directly with scopeRoot = a vs b changes :scope > .item evaluation.
	const sameParent = doc.createElement('div');
	const x = doc.createElement('span');
	x.setAttribute('class', 'x');
	const y = doc.createElement('span');
	y.setAttribute('class', 'x');
	sameParent.appendChild(x);
	sameParent.appendChild(y);
	wrapper.appendChild(sameParent);
	assert.equal(y.matches(':nth-child(2 of :scope > .x)'), false);
	assert.deepEqual(
		Array.from(sameParent.querySelectorAll(':nth-child(2 of :scope > .x)')),
		[y],
	);
});
