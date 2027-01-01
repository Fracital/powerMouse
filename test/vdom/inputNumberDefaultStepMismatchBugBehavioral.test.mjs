import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const built = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM';
				export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('number input defaults step to 1 when absent, zero, negative, or invalid while honoring step=any and min base', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadVdom();
	const doc = new VirtualDocument();

	const makeNum = (attrs = {}) => {
		const el = createHtmlElementForTag(doc, 'input');
		el.setAttribute('type', 'number');
		for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
		return el;
	};

	// Missing step defaults to 1 (E2452).
	const noStep = makeNum({ value: '1.5' });
	assert.equal(noStep.validity.stepMismatch, true);
	noStep.value = '2';
	assert.equal(noStep.validity.stepMismatch, false);

	// Zero, negative, and invalid step values default to 1 (E2457/E2461).
	for (const badStep of ['0', '-2', 'abc', 'Infinity', '']) {
		const inp = makeNum({ step: badStep, value: '1.5' });
		assert.equal(inp.validity.stepMismatch, true, `step=${badStep}`);
		inp.value = '3';
		assert.equal(inp.validity.stepMismatch, false, `step=${badStep} int`);
	}

	// step="any" skips stepMismatch (case-insensitive).
	const anyStep = makeNum({ step: 'ANY', value: '1.5' });
	assert.equal(anyStep.validity.stepMismatch, false);

	// Default step preserves min step base.
	const withMin = makeNum({ min: '0.5', value: '1.5' });
	assert.equal(withMin.validity.stepMismatch, false);
	withMin.value = '2';
	assert.equal(withMin.validity.stepMismatch, true);

	// Explicit valid step still works.
	const halfStep = makeNum({ step: '0.5', value: '1.5' });
	assert.equal(halfStep.validity.stepMismatch, false);
	halfStep.value = '1.25';
	assert.equal(halfStep.validity.stepMismatch, true);
});
