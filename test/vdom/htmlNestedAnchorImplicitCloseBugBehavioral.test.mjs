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

test('nested <a> implicitly closes open outer <a> per HTML 13.2.6.4.7', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const div = doc.createElement('div');

	// Direct nested <a> becomes siblings.
	div.innerHTML = '<a href="/1">one<a href="/2">two</a></a>';
	assert.equal(div.children.length, 2);
	assert.equal(div.children[0].localName, 'a');
	assert.equal(div.children[0].getAttribute('href'), '/1');
	assert.equal(div.children[0].textContent, 'one');
	assert.equal(div.children[1].localName, 'a');
	assert.equal(div.children[1].getAttribute('href'), '/2');
	assert.equal(div.children[1].textContent, 'two');

	// Nested <a> inside an inline wrapper still closes the outer <a>.
	div.innerHTML = '<a href="/1"><span>one<a href="/2">two</a></span></a>';
	assert.equal(div.children.length, 2);
	assert.equal(div.children[0].getAttribute('href'), '/1');
	assert.equal(div.children[0].textContent, 'one');
	assert.equal(div.children[1].getAttribute('href'), '/2');
	assert.equal(div.children[1].textContent, 'two');

	// Scope boundary (table cell) isolates inner <a> from outer <a>.
	div.innerHTML =
		'<a href="/outer"><table><tr><td><a href="/inner">in</a></td></tr></table></a>';
	assert.equal(div.children.length, 1);
	assert.equal(div.children[0].getAttribute('href'), '/outer');
	assert.equal(
		div.children[0].querySelector('td a')?.getAttribute('href'),
		'/inner',
	);
});
