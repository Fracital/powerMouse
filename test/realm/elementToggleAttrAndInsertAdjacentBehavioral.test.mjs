import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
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

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { VirtualDocument } = mod;

describe('src/vdom/VirtualDOM.ts VirtualElement toggleAttribute, setAttributeNode, and insertAdjacent behavioral', () => {
	test('toggleAttribute and setAttributeNode/NS update attributes and validate inputs', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('button');

		assert.equal(el.toggleAttribute('disabled'), true);
		assert.equal(el.getAttribute('disabled'), '');
		assert.equal(el.toggleAttribute('disabled'), false);
		assert.equal(el.hasAttribute('disabled'), false);

		assert.equal(el.toggleAttribute('hidden', true), true);
		assert.equal(el.toggleAttribute('hidden', true), true);
		assert.equal(el.toggleAttribute('hidden', false), false);
		assert.equal(el.hasAttribute('hidden'), false);

		assert.equal(el.setAttributeNode({ name: 'data-a', value: '1' }), null);
		assert.equal(el.getAttribute('data-a'), '1');
		assert.equal(el.setAttributeNodeNS({ name: 'data-b', value: null }), null);
		assert.equal(el.getAttribute('data-b'), '');

		assert.throws(() => el.setAttributeNode(null), TypeError);
		assert.throws(
			() => el.setAttributeNode({ name: 123, value: 'x' }),
			TypeError,
		);
	});

	test('insertAdjacentElement and insertAdjacentText handle all 4 positions and SyntaxError', () => {
		const doc = new VirtualDocument();
		const parent = doc.createElement('div');
		const target = doc.createElement('span');

		// Detached target returns null for beforebegin/afterend.
		const extra = doc.createElement('i');
		assert.equal(target.insertAdjacentElement('beforebegin', extra), null);
		assert.equal(target.insertAdjacentElement('afterend', extra), null);
		target.insertAdjacentText('beforebegin', 'ignored');
		target.insertAdjacentText('afterend', 'ignored');

		parent.appendChild(target);
		const before = doc.createElement('b');
		const after = doc.createElement('u');
		const first = doc.createElement('em');
		const last = doc.createElement('s');

		assert.equal(target.insertAdjacentElement('BEFOREBEGIN', before), before);
		assert.equal(target.insertAdjacentElement('AfterEnd', after), after);
		assert.equal(target.insertAdjacentElement('afterbegin', first), first);
		assert.equal(target.insertAdjacentElement('beforeend', last), last);
		assert.deepEqual(
			parent.children.map((c) => c.localName),
			['b', 'span', 'u'],
		);
		assert.deepEqual(
			target.children.map((c) => c.localName),
			['em', 's'],
		);

		target.insertAdjacentText('beforebegin', 't0');
		target.insertAdjacentText('afterbegin', 't1');
		target.insertAdjacentText('beforeend', 't2');
		target.insertAdjacentText('afterend', 't3');
		assert.equal(target.previousSibling?.textContent, 't0');
		assert.equal(target.firstChild?.textContent, 't1');
		assert.equal(target.lastChild?.textContent, 't2');
		assert.equal(target.nextSibling?.textContent, 't3');

		assert.throws(
			() => target.insertAdjacentElement('invalid', doc.createElement('p')),
			(err) => err?.name === 'SyntaxError',
		);
		assert.throws(
			() => target.insertAdjacentText('invalid', 'x'),
			(err) => err?.name === 'SyntaxError',
		);
	});
});
