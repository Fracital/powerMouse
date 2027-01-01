import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('HTML5 parser ignores non-void self-closing, keeps first duplicate attr, closes p/li/dt/dd, and inserts tbody', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const el = doc.createElement('div');

	// E121: /> is ignored on non-void HTML elements, honored on SVG foreign elements and void tags.
	el.innerHTML = '<div/><p>after</p>';
	assert.equal(el.children.length, 1);
	assert.equal(el.firstElementChild.localName, 'div');
	assert.equal(el.firstElementChild.firstElementChild.localName, 'p');

	el.innerHTML = '<svg><circle r="5"/><rect width="10"/></svg>';
	assert.equal(el.firstElementChild.children.length, 2);
	assert.equal(el.firstElementChild.children[0].localName, 'circle');
	assert.equal(el.firstElementChild.children[1].localName, 'rect');

	// E122: duplicate attributes keep the first value.
	el.innerHTML = '<div data-a="1" data-a="2"></div>';
	assert.equal(el.firstElementChild.getAttribute('data-a'), '1');

	// E123: implicit close of <p>, <li>, <dt>/<dd>, and implicit <tbody> under <table>.
	el.innerHTML = '<p>one<p>two';
	assert.equal(el.children.length, 2);
	assert.equal(el.children[0].textContent, 'one');
	assert.equal(el.children[1].textContent, 'two');

	el.innerHTML = '<ul><li>one<li>two</ul>';
	assert.equal(el.firstElementChild.children.length, 2);
	assert.equal(el.firstElementChild.children[0].textContent, 'one');
	assert.equal(el.firstElementChild.children[1].textContent, 'two');

	el.innerHTML = '<dl><dt>k1<dd>v1<dt>k2<dd>v2</dl>';
	assert.equal(el.firstElementChild.children.length, 4);

	el.innerHTML = '<table><tr><td>hi</td></tr></table>';
	const table = el.firstElementChild;
	assert.equal(table.firstElementChild.localName, 'tbody');
	assert.equal(table.firstElementChild.firstElementChild.localName, 'tr');
});
