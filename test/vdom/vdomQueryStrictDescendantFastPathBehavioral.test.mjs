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

test('querySelector and querySelectorAll exclude root itself and filter strict descendants across id, attr, and compound caches', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const main = doc.createElement('main');
	const section = doc.createElement('section');
	section.setAttribute('id', 'box');
	section.setAttribute('data-role', 'panel');
	section.setAttribute('class', 'item');
	doc.appendChild(main);
	main.appendChild(section);

	const inner = doc.createElement('div');
	inner.setAttribute('id', 'box');
	inner.setAttribute('data-role', 'panel');
	inner.setAttribute('class', 'item');
	section.appendChild(inner);

	const sibling = doc.createElement('div');
	sibling.setAttribute('data-role', 'panel');
	sibling.setAttribute('class', 'item');
	main.appendChild(sibling);

	// Warm doc-level attr and compound caches first.
	assert.equal(doc.querySelectorAll('[data-role="panel"]').length, 3);
	assert.equal(doc.querySelectorAll('div.item').length, 2);

	// #id fast paths.
	assert.equal(section.querySelector('#box'), inner);
	assert.deepEqual(Array.from(section.querySelectorAll('#box')), [inner]);
	assert.equal(inner.querySelector('#box'), null);
	assert.deepEqual(Array.from(inner.querySelectorAll('#box')), []);

	// [attr] fast paths.
	assert.equal(section.querySelector('[data-role="panel"]'), inner);
	assert.deepEqual(
		Array.from(section.querySelectorAll('[data-role="panel"]')),
		[inner],
	);
	assert.equal(inner.querySelector('[data-role="panel"]'), null);

	// Compound cached candidate path.
	assert.deepEqual(Array.from(section.querySelectorAll('div.item')), [inner]);
	assert.deepEqual(Array.from(inner.querySelectorAll('div.item')), []);
	assert.deepEqual(Array.from(main.querySelectorAll('div.item')), [
		inner,
		sibling,
	]);
});
