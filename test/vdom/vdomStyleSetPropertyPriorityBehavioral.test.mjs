import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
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
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('VirtualStyleDeclaration.setProperty rejects invalid priority and inline !important', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const el = doc.createElement('div');

	el.style.setProperty('background-color', 'blue');
	assert.equal(el.style.getPropertyValue('background-color'), 'blue');
	assert.equal(el.style.getPropertyPriority('background-color'), '');

	// Invalid priority must be ignored without overwriting or clearing the property.
	el.style.setProperty('background-color', 'green', 'INVALID');
	assert.equal(el.style.getPropertyValue('background-color'), 'blue');
	assert.equal(el.style.getPropertyPriority('background-color'), '');

	el.style.setProperty('background-color', '', 'INVALID');
	assert.equal(el.style.getPropertyValue('background-color'), 'blue');

	// !important inside the value argument is ignored by setProperty per CSSOM.
	el.style.setProperty('background-color', 'red !important');
	assert.equal(el.style.getPropertyValue('background-color'), 'blue');
	assert.equal(el.style.getPropertyPriority('background-color'), '');

	// Explicit case-insensitive 'important' priority still works.
	el.style.setProperty('background-color', 'purple', 'Important');
	assert.equal(el.style.getPropertyValue('background-color'), 'purple');
	assert.equal(el.style.getPropertyPriority('background-color'), 'important');

	// Proxy property setter continues to parse trailing !important.
	el.style.backgroundColor = 'orange !important';
	assert.equal(el.style.getPropertyValue('background-color'), 'orange');
	assert.equal(el.style.getPropertyPriority('background-color'), 'important');
});
