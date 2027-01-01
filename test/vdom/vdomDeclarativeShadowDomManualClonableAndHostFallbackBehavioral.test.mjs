import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadVdom() {
	const result = await esbuild.build({
		entryPoints: [path.join(ROOT, 'src/vdom/VirtualDOM.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('Declarative Shadow DOM supports shadowrootslotassignment=manual, clonable cloneNode(true), and non-host fallback', async () => {
	const { VirtualDocument } = await loadVdom();
	const doc = new VirtualDocument('https://example.com/');

	// 1. shadowrootslotassignment="manual" sets slotAssignment="manual"
	const hostManual = doc.createElement('div');
	hostManual.setHTMLUnsafe(
		'<template shadowrootmode="open" shadowrootslotassignment="manual"><slot></slot></template>',
	);
	assert.equal(hostManual.shadowRoot?.slotAssignment, 'manual');

	// Default/invalid shadowrootslotassignment stays "named"
	const hostNamed = doc.createElement('div');
	hostNamed.setHTMLUnsafe(
		'<template shadowrootmode="open" shadowrootslotassignment="bogus"><slot></slot></template>',
	);
	assert.equal(hostNamed.shadowRoot?.slotAssignment, 'named');

	// 2. clonable=true shadow root is cloned by cloneNode(true)
	const hostClonable = doc.createElement('div');
	hostClonable.setHTMLUnsafe(
		'<template shadowrootmode="open" shadowrootclonable shadowrootslotassignment="manual"><span id="inner">hi</span></template><p>light</p>',
	);
	assert.equal(hostClonable.shadowRoot?.clonable, true);
	const cloned = hostClonable.cloneNode(true);
	assert.ok(cloned.shadowRoot, 'cloned host should keep clonable shadowRoot');
	assert.equal(cloned.shadowRoot.clonable, true);
	assert.equal(cloned.shadowRoot.slotAssignment, 'manual');
	assert.equal(cloned.shadowRoot.innerHTML, '<span id="inner">hi</span>');
	assert.equal(cloned.children[0]?.tagName, 'P');

	// Non-clonable shadow root is NOT cloned by cloneNode(true)
	const hostPlain = doc.createElement('div');
	hostPlain.setHTMLUnsafe(
		'<template shadowrootmode="open"><span>no</span></template>',
	);
	assert.equal(hostPlain.cloneNode(true).shadowRoot, null);

	// 3. Non-shadow-host element falls back to inert <template> instead of throwing (E3437)
	const input = doc.createElement('input');
	assert.doesNotThrow(() => {
		input.setHTMLUnsafe(
			'<template shadowrootmode="open"><span>x</span></template>',
		);
	});
	assert.equal(input.shadowRoot, null);
	assert.equal(input.children[0]?.tagName, 'TEMPLATE');
});
