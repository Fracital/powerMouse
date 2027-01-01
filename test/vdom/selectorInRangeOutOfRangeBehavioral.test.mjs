import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: [
				"export { VirtualDocument } from './src/vdom/VirtualDOM.ts';",
				"export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';",
			].join('\n'),
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test(':in-range and :out-of-range match constrained number inputs', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	doc._onElementCreated = null;

	const input = createHtmlElementForTag(doc, 'input');
	input.setAttribute('type', 'number');
	input.setAttribute('min', '1');
	input.setAttribute('max', '10');
	doc.appendChild(input);

	// Empty value matches neither.
	assert.equal(input.matches(':in-range'), false);
	assert.equal(input.matches(':out-of-range'), false);

	input.value = '5';
	assert.equal(input.matches(':in-range'), true);
	assert.equal(input.matches(':out-of-range'), false);

	input.value = '20';
	assert.equal(input.matches(':in-range'), false);
	assert.equal(input.matches(':out-of-range'), true);

	input.value = '0';
	assert.equal(input.matches(':in-range'), false);
	assert.equal(input.matches(':out-of-range'), true);

	// Unconstrained input matches neither.
	const free = createHtmlElementForTag(doc, 'input');
	free.setAttribute('type', 'number');
	free.value = '5';
	assert.equal(free.matches(':in-range'), false);
	assert.equal(free.matches(':out-of-range'), false);
});
