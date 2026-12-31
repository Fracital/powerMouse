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

describe('src/vdom/VirtualDOM.ts VirtualElement.checkVisibility behavioral', () => {
	test('checks connectivity, hidden/until-found, dialog, popover, and ancestor chains', () => {
		const doc = new VirtualDocument();
		const parent = doc.createElement('div');
		const child = doc.createElement('span');
		parent.appendChild(child);

		assert.equal(child.checkVisibility(), false);
		doc.appendChild(parent);
		assert.equal(child.checkVisibility(), true);

		parent.setAttribute('hidden', '');
		assert.equal(child.checkVisibility(), false);
		parent.setAttribute('hidden', 'until-found');
		assert.equal(child.checkVisibility(), true);
		parent.removeAttribute('hidden');

		const dialog = doc.createElement('dialog');
		doc.appendChild(dialog);
		assert.equal(dialog.checkVisibility(), false);
		dialog.setAttribute('open', '');
		assert.equal(dialog.checkVisibility(), true);

		const pop = doc.createElement('div');
		pop.setAttribute('popover', 'auto');
		doc.appendChild(pop);
		assert.equal(pop.checkVisibility(), false);
		pop.showPopover();
		assert.equal(pop.checkVisibility(), true);
	});

	test('respects display, content-visibility, opacity, and visibility options', () => {
		const doc = new VirtualDocument();
		const ancestor = doc.createElement('div');
		const el = doc.createElement('p');
		ancestor.appendChild(el);
		doc.appendChild(ancestor);

		ancestor.setAttribute('style', 'display: none !important;');
		assert.equal(el.checkVisibility(), false);

		ancestor.setAttribute('style', 'content-visibility: hidden');
		assert.equal(el.checkVisibility(), false);

		ancestor.setAttribute('style', 'content-visibility: auto');
		assert.equal(el.checkVisibility(), true);
		assert.equal(
			ancestor.checkVisibility({ contentVisibilityAuto: true }),
			true,
		);
		assert.equal(el.checkVisibility({ contentVisibilityAuto: true }), false);

		ancestor.removeAttribute('style');
		el.style.setProperty('opacity', '0');
		assert.equal(el.checkVisibility(), true);
		assert.equal(el.checkVisibility({ checkOpacity: true }), false);
		assert.equal(el.checkVisibility({ opacityProperty: true }), false);

		el.style.removeProperty('opacity');
		el.style.setProperty('visibility', 'collapse');
		assert.equal(el.checkVisibility(), true);
		assert.equal(el.checkVisibility({ checkVisibilityCSS: true }), false);
		assert.equal(el.checkVisibility({ visibilityProperty: true }), false);
	});
});
