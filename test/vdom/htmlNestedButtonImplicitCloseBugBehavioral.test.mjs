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

test('nested <button> implicitly closes open outer <button> per HTML 13.2.6.4.7', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const div = doc.createElement('div');

	// Direct nested <button> becomes siblings.
	div.innerHTML = '<button id="b1">one<button id="b2">two</button></button>';
	assert.equal(div.children.length, 2);
	assert.equal(div.children[0].localName, 'button');
	assert.equal(div.children[0].getAttribute('id'), 'b1');
	assert.equal(div.children[0].textContent, 'one');
	assert.equal(div.children[1].localName, 'button');
	assert.equal(div.children[1].getAttribute('id'), 'b2');
	assert.equal(div.children[1].textContent, 'two');

	// Nested <button> inside an inline wrapper still closes the outer <button>.
	div.innerHTML =
		'<button id="b1"><span>one<button id="b2">two</button></span></button>';
	assert.equal(div.children.length, 2);
	assert.equal(div.children[0].getAttribute('id'), 'b1');
	assert.equal(div.children[0].textContent, 'one');
	assert.equal(div.children[1].getAttribute('id'), 'b2');
	assert.equal(div.children[1].textContent, 'two');

	// Scope boundary (table cell) isolates inner <button> from outer <button>.
	div.innerHTML =
		'<button id="outer"><table><tr><td><button id="inner">in</button></td></tr></table></button>';
	assert.equal(div.children.length, 1);
	assert.equal(div.children[0].getAttribute('id'), 'outer');
	assert.equal(
		div.children[0].querySelector('td button')?.getAttribute('id'),
		'inner',
	);
});
