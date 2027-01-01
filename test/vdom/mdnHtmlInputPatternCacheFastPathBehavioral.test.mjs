import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { parseHTMLDocument } from './src/vdom/VirtualDOM.ts';
				export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('HTMLInputElement pattern validity caches compiled regexes, ignores invalid patterns, and evicts cleanly past 256 entries', async () => {
	const { createHtmlElementForTag, parseHTMLDocument } = await loadVdom();
	const doc = parseHTMLDocument(
		'<!doctype html><html><body></body></html>',
		'https://example.com/',
	);
	const input = createHtmlElementForTag(doc, 'input');
	doc.body.appendChild(input);

	// Valid pattern reused across matching and non-matching values.
	input.setAttribute('pattern', '[A-Z]{2}-\\d{3}');
	for (let i = 0; i < 4; i++) {
		input.value = 'AB-123';
		assert.equal(input.validity.patternMismatch, false);
		assert.equal(input.checkValidity(), true);
		input.value = 'ab-123';
		assert.equal(input.validity.patternMismatch, true);
		assert.equal(input.checkValidity(), false);
	}

	// Empty value never triggers patternMismatch.
	input.value = '';
	assert.equal(input.validity.patternMismatch, false);

	// Invalid pattern is ignored per HTML spec across repeated checks.
	input.setAttribute('pattern', '[unclosed');
	input.value = 'anything';
	for (let i = 0; i < 3; i++) {
		assert.equal(input.validity.patternMismatch, false);
		assert.equal(input.checkValidity(), true);
	}

	// Fill beyond the 256-entry cache limit and verify evicted and new patterns stay accurate.
	for (let i = 0; i < 280; i++) {
		input.setAttribute('pattern', `code-${i}-[a-z]{2}`);
		input.value = `code-${i}-ok`;
		assert.equal(input.validity.patternMismatch, false);
		input.value = `code-${i}-99`;
		assert.equal(input.validity.patternMismatch, true);
	}
	input.setAttribute('pattern', 'code-0-[a-z]{2}');
	input.value = 'code-0-hi';
	assert.equal(input.validity.patternMismatch, false);
	input.value = 'code-0-12';
	assert.equal(input.validity.patternMismatch, true);
});
