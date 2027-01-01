import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { VirtualDocument, createHtmlElementForTag } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

test('input[type=date] sanitizes invalid dates and computes valueAsNumber and valueAsDate', () => {
	const doc = new VirtualDocument();
	const input = createHtmlElementForTag(doc, 'input');
	input.type = 'date';

	assert.equal(Number.isNaN(input.valueAsNumber), true);
	assert.equal(input.valueAsDate, null);

	input.value = '2027-01-01';
	assert.equal(input.value, '2027-01-01');
	assert.equal(input.valueAsNumber, 1798761600000);
	assert.equal(input.valueAsDate instanceof Date, true);
	assert.equal(input.valueAsDate.getTime(), 1798761600000);

	input.value = '2027-99-99';
	assert.equal(input.value, '');
	assert.equal(Number.isNaN(input.valueAsNumber), true);
	assert.equal(input.valueAsDate, null);

	input.value = '2027-02-29';
	assert.equal(input.value, '');

	input.value = '2028-02-29';
	assert.equal(input.value, '2028-02-29');

	input.valueAsNumber = Date.UTC(2030, 5, 15);
	assert.equal(input.value, '2030-06-15');

	input.valueAsDate = new Date(Date.UTC(2025, 11, 31));
	assert.equal(input.value, '2025-12-31');

	input.valueAsDate = null;
	assert.equal(input.value, '');
	assert.equal(input.valueAsDate, null);
});
