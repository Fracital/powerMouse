import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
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
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(url);
}

test('VirtualHTMLInputElement stepUp/stepDown follow WHATWG HTML 4.10.5.7', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadVdom();
	const doc = new VirtualDocument();
	let nextId = 1;
	const makeInput = () => createHtmlElementForTag(doc, 'input', nextId++);

	// Non-steppable types throw InvalidStateError.
	const textInput = makeInput();
	textInput.type = 'text';
	assert.throws(
		() => textInput.stepUp(),
		(err) => err.name === 'InvalidStateError',
	);
	assert.throws(
		() => textInput.stepDown(),
		(err) => err.name === 'InvalidStateError',
	);

	// step="any" throws InvalidStateError.
	const anyStep = makeInput();
	anyStep.type = 'number';
	anyStep.step = 'any';
	assert.throws(
		() => anyStep.stepUp(),
		(err) => err.name === 'InvalidStateError',
	);

	// Default step=1 on empty number input starts at 0.
	const num = makeInput();
	num.type = 'number';
	num.stepUp();
	assert.equal(num.value, '1');
	num.stepUp(4);
	assert.equal(num.value, '5');
	num.stepDown(2);
	assert.equal(num.value, '3');
	num.stepDown(-1);
	assert.equal(num.value, '4');

	// Respects min, max, and step grid alignment.
	const bounded = makeInput();
	bounded.type = 'number';
	bounded.min = '10';
	bounded.max = '15';
	bounded.step = '2';
	bounded.stepUp();
	assert.equal(bounded.value, '10');
	bounded.stepUp(10);
	assert.equal(bounded.value, '14');
	bounded.stepDown(10);
	assert.equal(bounded.value, '10');

	// Works on type="range" and handles decimal steps cleanly.
	const range = makeInput();
	range.type = 'range';
	range.step = '0.1';
	range.value = '0.1';
	range.stepUp(2);
	assert.equal(range.value, '0.3');
	range.stepDown();
	assert.equal(range.value, '0.2');
});
