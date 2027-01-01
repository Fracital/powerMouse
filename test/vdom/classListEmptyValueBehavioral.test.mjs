import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	entryPoints: ['src/vdom/VirtualDOM.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { VirtualDocument } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

test('classList sets class attribute to empty string instead of removing it when last token is removed', () => {
	const doc = new VirtualDocument();
	const el = doc.createElement('div');

	// remove() on element with class attribute
	el.setAttribute('class', 'a b');
	el.classList.remove('a', 'b');
	assert.equal(el.getAttribute('class'), '');
	assert.equal(el.hasAttribute('class'), true);

	// toggle() removing last token
	el.setAttribute('class', 'a b');
	el.classList.toggle('a');
	el.classList.toggle('b');
	assert.equal(el.getAttribute('class'), '');
	assert.equal(el.hasAttribute('class'), true);

	// add() then remove()
	const el2 = doc.createElement('span');
	el2.classList.add('x');
	el2.classList.remove('x');
	assert.equal(el2.getAttribute('class'), '');
	assert.equal(el2.hasAttribute('class'), true);

	// remove() on element without class attribute does not create one
	const el3 = doc.createElement('p');
	el3.classList.remove('missing');
	assert.equal(el3.getAttribute('class'), null);
	assert.equal(el3.hasAttribute('class'), false);
});
