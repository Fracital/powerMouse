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

describe('src/vdom/VirtualDOM.ts cloneNode, template, and closest/matches', () => {
	test('cloneNode shallow vs deep preserves attributes and isolates mutations', () => {
		const { doc, body } = makeDoc();
		const card = doc.createElement('div');
		card.setAttribute('id', 'orig');
		card.setAttribute('data-role', 'card');
		const title = doc.createElement('h2');
		title.appendChild(doc.createTextNode('Hello'));
		card.appendChild(title);
		body.appendChild(card);

		const shallow = card.cloneNode(false);
		assert.equal(shallow.getAttribute('id'), 'orig');
		assert.equal(shallow.getAttribute('data-role'), 'card');
		assert.equal(shallow.childNodes.length, 0);
		assert.equal(shallow.parentNode, null);

		const deep = card.cloneNode(true);
		assert.equal(deep.getAttribute('data-role'), 'card');
		assert.equal(deep.childNodes.length, 1);
		assert.notEqual(deep.firstChild, title);
		assert.equal(deep.firstChild.textContent, 'Hello');

		deep.firstChild.textContent = 'Mutated';
		assert.equal(title.textContent, 'Hello');
	});

	test('closest and matches resolve self, ancestors, missing selectors, and throw on invalid syntax', () => {
		const { doc, body } = makeDoc();
		const section = doc.createElement('section');
		section.setAttribute('class', 'wrapper');
		const article = doc.createElement('article');
		article.setAttribute('data-kind', 'post');
		const btn = doc.createElement('button');
		btn.setAttribute('class', 'cta');
		article.appendChild(btn);
		section.appendChild(article);
		body.appendChild(section);

		assert.equal(btn.matches('button.cta'), true);
		assert.equal(btn.matches('article'), false);
		assert.equal(btn.closest('button.cta'), btn);
		assert.equal(btn.closest('[data-kind="post"]'), article);
		assert.equal(btn.closest('section.wrapper'), section);
		assert.equal(btn.closest('nav'), null);
		assert.throws(() => btn.matches('[[invalid'), SyntaxError);
		assert.throws(() => btn.closest('[[invalid'), SyntaxError);
	});

	test('template element exposes content fragment and isolates children from main tree queries', () => {
		const { doc, body } = makeDoc();
		const tpl = doc.createElement('template');
		const tplSpan = doc.createElement('span');
		tplSpan.setAttribute('class', 'inside-tpl');
		tpl.content.appendChild(tplSpan);
		body.appendChild(tpl);

		assert.equal(body.querySelector('.inside-tpl'), null);
		assert.equal(tpl.content.querySelector('.inside-tpl'), tplSpan);

		const clonedFrag = tpl.content.cloneNode(true);
		assert.equal(clonedFrag.childNodes.length, 1);
		assert.notEqual(clonedFrag.firstChild, tplSpan);
		assert.equal(clonedFrag.firstChild.getAttribute('class'), 'inside-tpl');
	});
});
