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

describe('src/vdom/VirtualDOM.ts idIndex tree order and innerHTML/setHTMLUnsafe modes behavioral', () => {
	test('getElementById returns the first matching element in tree order for duplicate IDs', () => {
		const doc = new VirtualDocument();
		const root = doc.createElement('div');
		doc.appendChild(root);

		const later = doc.createElement('span');
		later.id = 'dup';
		root.appendChild(later);
		assert.equal(doc.getElementById('dup'), later);

		const earlier = doc.createElement('p');
		earlier.id = 'dup';
		root.insertBefore(earlier, later);
		assert.equal(doc.getElementById('dup'), earlier);

		root.removeChild(earlier);
		assert.equal(doc.getElementById('dup'), later);
		assert.equal(doc._isPendingRemovedFromHost(earlier), true);

		doc._markPendingRemovedDestroyedOnHost();
		assert.equal(doc._isPendingRemovedFromHost(earlier), false);
		assert.equal(earlier._needsHostRecreate, true);
		assert.equal(earlier._hostChildSynced, false);
	});

	test('innerHTML treats rawtext tags literally and setHTMLUnsafe hydrates declarative shadow roots', () => {
		const doc = new VirtualDocument();
		const styleEl = doc.createElement('style');
		styleEl.innerHTML = 'div > span { color: red; }';
		assert.equal(styleEl.childNodes.length, 1);
		assert.equal(styleEl.textContent, 'div > span { color: red; }');

		const host = doc.createElement('div');
		host.setHTMLUnsafe(
			'<template shadowrootmode="open"><p>shadow</p></template><span>light</span>',
		);
		assert.ok(host.shadowRoot);
		assert.equal(host.shadowRoot.mode, 'open');
		assert.equal(host.shadowRoot.textContent, 'shadow');
		assert.equal(host.children.length, 1);
		assert.equal(host.firstElementChild.textContent, 'light');
	});
});
