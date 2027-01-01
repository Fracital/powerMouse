import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

async function loadModules() {
	const entry = `
		export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
		export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';
	`;
	const result = await esbuild.build({
		stdin: {
			contents: entry,
			resolveDir: repoRoot,
			loader: 'ts',
			sourcefile: 'virtual-input-selection.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
	);
}

test('VirtualHTMLInputElement: selection APIs enforce HTML selectable input types', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();

	// Non-selectable types return null from getters and throw InvalidStateError on mutators
	for (const nonSelectable of [
		'checkbox',
		'radio',
		'number',
		'email',
		'hidden',
		'date',
		'range',
	]) {
		const el = createHtmlElementForTag(doc, 'input');
		el.setAttribute('type', nonSelectable);
		assert.equal(el.selectionStart, null, `${nonSelectable} selectionStart`);
		assert.equal(el.selectionEnd, null, `${nonSelectable} selectionEnd`);
		assert.equal(
			el.selectionDirection,
			null,
			`${nonSelectable} selectionDirection`,
		);
		assert.throws(
			() => el.setSelectionRange(0, 1),
			(err) => err?.name === 'InvalidStateError',
			`${nonSelectable} setSelectionRange`,
		);
		assert.throws(
			() => {
				el.selectionStart = 0;
			},
			(err) => err?.name === 'InvalidStateError',
			`${nonSelectable} selectionStart setter`,
		);
		assert.throws(
			() => {
				el.selectionEnd = 0;
			},
			(err) => err?.name === 'InvalidStateError',
			`${nonSelectable} selectionEnd setter`,
		);
		assert.throws(
			() => {
				el.selectionDirection = 'forward';
			},
			(err) => err?.name === 'InvalidStateError',
			`${nonSelectable} selectionDirection setter`,
		);
	}

	// Selectable types continue to work normally
	for (const selectable of ['text', 'search', 'url', 'tel', 'password']) {
		const el = createHtmlElementForTag(doc, 'input');
		el.setAttribute('type', selectable);
		el.value = 'abcdef';
		el.setSelectionRange(1, 4, 'forward');
		assert.equal(el.selectionStart, 1);
		assert.equal(el.selectionEnd, 4);
		assert.equal(el.selectionDirection, 'forward');
		el.selectionStart = 2;
		assert.equal(el.selectionStart, 2);
		el.selectionEnd = 5;
		assert.equal(el.selectionEnd, 5);
		el.selectionDirection = 'backward';
		assert.equal(el.selectionDirection, 'backward');
	}
});
