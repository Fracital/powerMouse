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

test('sibling/child pointers, toggleAttribute, and outerHTML escaping match DOM spec', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const parent = doc.createElement('div');
	const t1 = doc.createTextNode('a');
	const e1 = doc.createElement('span');
	const c1 = doc.createComment('mid');
	const e2 = doc.createElement('b');
	const t2 = doc.createTextNode('z');
	parent.appendChild(t1);
	parent.appendChild(e1);
	parent.appendChild(c1);
	parent.appendChild(e2);
	parent.appendChild(t2);

	// Mixed child and sibling pointers.
	assert.equal(parent.childNodes.length, 5);
	assert.equal(parent.children.length, 2);
	assert.equal(parent.childElementCount, 2);
	assert.equal(parent.firstChild, t1);
	assert.equal(parent.lastChild, t2);
	assert.equal(parent.firstElementChild, e1);
	assert.equal(parent.lastElementChild, e2);
	assert.equal(e1.previousSibling, t1);
	assert.equal(e1.nextSibling, c1);
	assert.equal(e1.previousElementSibling, null);
	assert.equal(e1.nextElementSibling, e2);
	assert.equal(e2.previousElementSibling, e1);
	assert.equal(e2.nextElementSibling, null);

	// toggleAttribute add, remove, force, value preservation, and validation.
	assert.equal(e1.toggleAttribute('hidden'), true);
	assert.equal(e1.getAttribute('hidden'), '');
	e1.setAttribute('hidden', 'until-found');
	assert.equal(e1.toggleAttribute('hidden', true), true);
	assert.equal(e1.getAttribute('hidden'), 'until-found');
	assert.equal(e1.toggleAttribute('hidden'), false);
	assert.equal(e1.hasAttribute('hidden'), false);
	assert.equal(e1.toggleAttribute('hidden', false), false);
	assert.throws(
		() => e1.toggleAttribute('bad name'),
		(err) => err?.name === 'InvalidCharacterError',
	);

	// setAttribute(null/undefined) coercion and outerHTML attribute escaping.
	e2.setAttribute('data-n', null);
	e2.setAttribute('data-u', undefined);
	e2.setAttribute('data-esc', 'a"b<c&d');
	assert.equal(e2.getAttribute('data-n'), 'null');
	assert.equal(e2.getAttribute('data-u'), 'undefined');
	assert.equal(
		e2.outerHTML,
		'<b data-n="null" data-u="undefined" data-esc="a&quot;b&lt;c&amp;d"></b>',
	);

	// Rawtext script/style serialization keeps text unescaped.
	const script = doc.createElement('script');
	script.textContent = 'if (a < b && c > d) {}';
	assert.equal(script.outerHTML, '<script>if (a < b && c > d) {}</script>');
});
