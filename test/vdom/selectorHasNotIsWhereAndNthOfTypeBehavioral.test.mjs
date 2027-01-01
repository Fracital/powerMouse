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

function makeDoc() {
	const doc = new VirtualDocument('https://example.com/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	return { doc, body };
}

describe('src/vdom/SelectorEngine.ts :has, :not, :is, :where, and nth-* edges', () => {
	test(':has matches direct child, adjacent sibling, and nested descendant combinators', () => {
		const { doc, body } = makeDoc();
		const card1 = doc.createElement('section');
		const h2 = doc.createElement('h2');
		const badge = doc.createElement('span');
		badge.setAttribute('class', 'badge');
		card1.appendChild(h2);
		card1.appendChild(badge);

		const card2 = doc.createElement('section');
		card2.appendChild(doc.createElement('p'));
		body.appendChild(card1);
		body.appendChild(card2);

		assert.equal(card1.matches(':has(> .badge)'), true);
		assert.equal(card2.matches(':has(> .badge)'), false);
		assert.equal(h2.matches(':has(+ .badge)'), true);
		assert.equal(badge.matches(':has(+ .badge)'), false);
		assert.equal(card1.matches(':has(h2, .missing)'), true);
		assert.equal(card2.matches(':has(h2, .missing)'), false);
	});

	test(':nth-of-type, :nth-last-of-type, :not, :is, and :where compose cleanly', () => {
		const { doc, body } = makeDoc();
		const wrap = doc.createElement('div');
		const items = ['p', 'span', 'p', 'em', 'p'].map((tag, idx) => {
			const el = doc.createElement(tag);
			el.id = `${tag}-${idx}`;
			wrap.appendChild(el);
			return el;
		});
		body.appendChild(wrap);

		assert.equal(items[0].matches(':nth-of-type(1)'), true);
		assert.equal(items[2].matches(':nth-of-type(2)'), true);
		assert.equal(items[4].matches(':nth-of-type(3)'), true);
		assert.equal(items[4].matches(':nth-last-of-type(1)'), true);
		assert.equal(items[2].matches(':nth-last-of-type(2)'), true);
		assert.equal(items[0].matches(':nth-last-of-type(3)'), true);

		assert.deepEqual(
			[...wrap.querySelectorAll(':is(p, em):not(:first-of-type)')].map(
				(el) => el.id,
			),
			['p-2', 'p-4'],
		);
		assert.deepEqual(
			[...wrap.querySelectorAll(':where(span, em)')].map((el) => el.id),
			['span-1', 'em-3'],
		);
	});
});
