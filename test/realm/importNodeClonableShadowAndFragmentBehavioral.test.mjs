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

describe('src/vdom/VirtualDOM.ts importNode clonable shadow and fragment behavioral', () => {
	test('importNode rejects invalid targets and handles fragment shallow/deep import', () => {
		const src = new VirtualDocument();
		const dst = new VirtualDocument();

		assert.throws(
			() => dst.importNode(null),
			(err) => err?.name === 'TypeError',
		);
		assert.throws(
			() => dst.importNode(src),
			(err) => err?.name === 'NotSupportedError',
		);
		const srHost = src.createElement('div');
		const sr = srHost.attachShadow({ mode: 'open' });
		assert.throws(
			() => dst.importNode(sr),
			(err) => err?.name === 'NotSupportedError',
		);

		const frag = src.createDocumentFragment();
		const span = src.createElement('span');
		span.textContent = 'hi';
		frag.appendChild(span);

		const shallow = dst.importNode(frag, false);
		assert.equal(shallow.ownerDocument, dst);
		assert.equal(shallow.childNodes.length, 0);

		const deep = dst.importNode(frag, true);
		assert.equal(deep.ownerDocument, dst);
		assert.equal(deep.childNodes.length, 1);
		assert.equal(deep.firstChild.ownerDocument, dst);
		assert.equal(deep.firstChild.textContent, 'hi');
		assert.notEqual(deep.firstChild, span);
	});

	test('importNode clones clonable shadow roots and skips non-clonable ones', () => {
		const src = new VirtualDocument();
		const dst = new VirtualDocument();

		const clonableHost = src.createElement('div');
		const clonableSr = clonableHost.attachShadow({
			mode: 'open',
			clonable: true,
			delegatesFocus: true,
			slotAssignment: 'manual',
			serializable: true,
		});
		const inner = src.createElement('em');
		inner.textContent = 'inside';
		clonableSr.appendChild(inner);

		const importedClonable = dst.importNode(clonableHost, true);
		assert.ok(importedClonable._vdomShadowRoot);
		assert.equal(importedClonable._vdomShadowRoot.ownerDocument, dst);
		assert.equal(importedClonable._vdomShadowRoot.mode, 'open');
		assert.equal(importedClonable._vdomShadowRoot.delegatesFocus, true);
		assert.equal(importedClonable._vdomShadowRoot.slotAssignment, 'manual');
		assert.equal(importedClonable._vdomShadowRoot.serializable, true);
		assert.equal(
			importedClonable._vdomShadowRoot.firstChild.textContent,
			'inside',
		);

		const nonClonableHost = src.createElement('section');
		nonClonableHost.attachShadow({ mode: 'open', clonable: false });
		const importedNonClonable = dst.importNode(nonClonableHost, true);
		assert.equal(importedNonClonable._vdomShadowRoot, null);
	});
});
