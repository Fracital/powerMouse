import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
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
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { VirtualDocument } = await loadVdom();

function makeDoc(html) {
	const doc = new VirtualDocument();
	const root = doc.createElement('html');
	const body = doc.createElement('body');
	root.appendChild(body);
	doc.appendChild(root);
	body.innerHTML = html;
	return { doc, body };
}

describe('VirtualDOM dataset, traversal, toggleAttribute, and insertAdjacent', () => {
	test('dataset maps camelCase/kebab-case and supports in, keys, and delete', () => {
		const { body } = makeDoc('<div id="d" data-user-id="42"></div>');
		const div = body.querySelector('#d');

		assert.equal(div.dataset.userId, '42');
		assert.equal('userId' in div.dataset, true);

		div.dataset.firstName = 'Ada';
		assert.equal(div.getAttribute('data-first-name'), 'Ada');
		assert.deepEqual(Object.keys(div.dataset).sort(), ['firstName', 'userId']);

		delete div.dataset.userId;
		assert.equal(div.hasAttribute('data-user-id'), false);
		assert.equal('userId' in div.dataset, false);
	});

	test('closest, contains, toggleAttribute, and insertAdjacentElement/HTML/Text work per spec', () => {
		const { doc, body } = makeDoc(
			'<section class="outer"><div id="target"><span>x</span></div></section>',
		);
		const section = body.querySelector('section');
		const target = body.querySelector('#target');
		const span = target.querySelector('span');

		assert.equal(span.closest('.outer'), section);
		assert.equal(span.closest('.missing'), null);
		assert.equal(section.contains(span), true);
		assert.equal(span.contains(section), false);

		assert.equal(target.toggleAttribute('hidden'), true);
		assert.equal(target.hasAttribute('hidden'), true);
		assert.equal(target.toggleAttribute('hidden', true), true);
		assert.equal(target.toggleAttribute('hidden', false), false);
		assert.equal(target.hasAttribute('hidden'), false);

		const beforeEl = doc.createElement('p');
		beforeEl.id = 'before';
		target.insertAdjacentElement('beforebegin', beforeEl);
		target.insertAdjacentHTML('afterbegin', '<em id="first">1</em>');
		target.insertAdjacentText('beforeend', '<esc>');
		target.insertAdjacentHTML('afterend', '<i id="after">2</i>');

		assert.equal(section.firstChild, beforeEl);
		assert.equal(target.firstChild.id, 'first');
		assert.equal(target.lastChild.nodeType, 3);
		assert.equal(target.lastChild.data, '<esc>');
		assert.equal(section.lastChild.id, 'after');

		assert.throws(
			() => target.insertAdjacentElement('invalid', beforeEl),
			(err) => err.name === 'SyntaxError',
		);
	});
});
