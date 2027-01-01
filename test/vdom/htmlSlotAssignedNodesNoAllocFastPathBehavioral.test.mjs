import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const built = esbuild.buildSync({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';
		`,
		resolveDir: path.resolve('.'),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { VirtualDocument, createHtmlElementForTag } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('HTMLSlotElement.assignedNodes skips Set allocation when flatten is false', () => {
	const src = fs.readFileSync(
		path.resolve('src/vdom/mdnHtmlElements.ts'),
		'utf8',
	);
	assert.ok(
		src.includes(
			'if (!options?.flatten) return this.findMatchingSlottables();',
		),
		'fast path guard missing in assignedNodes',
	);
});

test('HTMLSlotElement.assignedNodes returns exact nodes for default and flattened calls', () => {
	const doc = new VirtualDocument();
	const host = createHtmlElementForTag(doc, 'div');
	const sr = host.attachShadow({ mode: 'open' });
	const slot = createHtmlElementForTag(doc, 'slot');
	const fallback = createHtmlElementForTag(doc, 'span');
	slot.appendChild(fallback);
	sr.appendChild(slot);

	// No slotted children: non-flattened returns [], flattened returns fallback.
	assert.deepEqual(slot.assignedNodes(), []);
	assert.deepEqual(slot.assignedNodes({ flatten: false }), []);
	assert.deepEqual(slot.assignedNodes({ flatten: true }), [fallback]);

	// Direct light-DOM child matches default slot.
	const item = createHtmlElementForTag(doc, 'p');
	host.appendChild(item);
	assert.deepEqual(slot.assignedNodes(), [item]);
	assert.deepEqual(slot.assignedNodes({ flatten: false }), [item]);
	assert.deepEqual(slot.assignedNodes({ flatten: true }), [item]);
});
