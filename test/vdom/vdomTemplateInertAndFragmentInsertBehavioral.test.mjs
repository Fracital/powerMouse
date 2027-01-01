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

describe('src/vdom/VirtualDOM.ts template inert doc and DocumentFragment edges', () => {
	test('template.content uses inert ownerDocument and deep clone preserves template children', () => {
		const doc = new VirtualDocument('https://example.com/');
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);

		const tpl = doc.createElement('template');
		tpl.innerHTML = '<div class="tpl-card"><span>inside</span></div>';
		body.appendChild(tpl);

		assert.equal(body.querySelector('.tpl-card'), null);
		assert.ok(tpl.content.querySelector('.tpl-card'));
		assert.notEqual(tpl.content.ownerDocument, doc);
		assert.equal(
			tpl.innerHTML,
			'<div class="tpl-card"><span>inside</span></div>',
		);

		const cloned = tpl.cloneNode(true);
		assert.notEqual(cloned.content, tpl.content);
		assert.ok(cloned.content.querySelector('.tpl-card'));
		assert.equal(
			cloned.content.querySelector('.tpl-card span').textContent,
			'inside',
		);
		assert.notEqual(
			cloned.content.querySelector('.tpl-card'),
			tpl.content.querySelector('.tpl-card'),
		);

		const shallow = tpl.cloneNode(false);
		assert.equal(shallow.content.childNodes.length, 0);
	});

	test('DocumentFragment querySelector/querySelectorAll and insertBefore move children cleanly', () => {
		const doc = new VirtualDocument('https://example.com/');
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);

		const frag = doc.createDocumentFragment();
		const a = doc.createElement('p');
		a.setAttribute('class', 'row');
		const b = doc.createElement('p');
		b.setAttribute('class', 'row');
		frag.appendChild(a);
		frag.appendChild(b);

		assert.equal(frag.querySelector('.row'), a);
		assert.equal(frag.querySelectorAll('.row').length, 2);

		const anchor = doc.createElement('hr');
		body.appendChild(anchor);
		body.insertBefore(frag, anchor);

		assert.equal(frag.childNodes.length, 0);
		assert.deepEqual([...body.childNodes], [a, b, anchor]);
	});
});
