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

describe('src/vdom/VirtualDOM.ts VirtualElement.removeAttribute side effects behavioral', () => {
	test('hides open popover, clears style/id/baseURI, and notifies attribute hook', () => {
		const doc = new VirtualDocument({
			url: 'https://example.test/a/page.html',
		});
		const html = doc.createElement('html');
		const head = doc.createElement('head');
		const base = doc.createElement('base');
		base.setAttribute('href', '../sub/');
		const pop = doc.createElement('div');
		pop.setAttribute('id', 'p1');
		pop.setAttribute('popover', 'auto');
		pop.style.setProperty('color', 'red');

		head.appendChild(base);
		html.appendChild(head);
		html.appendChild(pop);
		doc.appendChild(html);

		assert.equal(doc.baseURI, 'https://example.test/sub/');
		assert.equal(doc.getElementById('p1'), pop);
		pop.showPopover();
		assert.equal(pop.matches(':popover-open'), true);

		const changed = [];
		doc._onAttributeChanged = (el, key, prev, next) => {
			changed.push([el.localName, key, prev, next]);
		};

		// Non-string, blank, and missing names are no-ops.
		pop.removeAttribute(123);
		pop.removeAttribute('   ');
		pop.removeAttribute('missing');
		assert.deepEqual(changed, []);

		pop.removeAttribute('POPOVER');
		assert.equal(pop.matches(':popover-open'), false);
		pop.removeAttribute('ID');
		assert.equal(doc.getElementById('p1'), null);
		pop.removeAttribute('STYLE');
		assert.equal(pop.style.length, 0);
		base.removeAttribute('href');
		assert.equal(doc.baseURI, 'https://example.test/a/page.html');

		// Dirty inline style flushes to the attribute before removeAttribute deletes it.
		assert.deepEqual(changed, [
			['div', 'popover', 'auto', null],
			['div', 'id', 'p1', null],
			['div', 'style', null, 'color: red;'],
			['div', 'style', 'color: red;', null],
			['base', 'href', '../sub/', null],
		]);
	});
});
