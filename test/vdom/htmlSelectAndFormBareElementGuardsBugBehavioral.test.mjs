import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';\nexport { VirtualDocument } from './src/vdom/VirtualDOM.ts';\n`,
			loader: 'ts',
			resolveDir: process.cwd(),
			sourcefile: 'select-form-guards.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('select selectedIndex/value and form checkValidity/reportValidity do not throw on bare innerHTML elements', async () => {
	const { createHtmlElementForTag, VirtualDocument } = await loadModules();
	const doc = new VirtualDocument('https://example.test/');

	// Select with bare option children from innerHTML
	const select = createHtmlElementForTag(doc, 'select');
	select.innerHTML = '<option value="a">A</option><option value="b">B</option>';
	const opts = select.options;
	assert.equal(opts.length, 2);

	select.selectedIndex = 1;
	assert.equal(opts[0].hasAttribute('selected'), false);
	assert.equal(opts[1].hasAttribute('selected'), true);

	select.selectedIndex = -1;
	assert.equal(opts[0].hasAttribute('selected'), false);
	assert.equal(opts[1].hasAttribute('selected'), false);

	select.value = 'b';
	assert.equal(opts[0].hasAttribute('selected'), false);
	assert.equal(opts[1].hasAttribute('selected'), true);

	select.value = 'missing';
	assert.equal(opts[0].hasAttribute('selected'), false);
	assert.equal(opts[1].hasAttribute('selected'), false);

	// Form with bare input child from innerHTML does not crash
	const form = createHtmlElementForTag(doc, 'form');
	form.innerHTML = '<input name="u" required>';
	assert.equal(form.checkValidity(), true);
	assert.equal(form.reportValidity(), true);

	// Upgraded invalid input still fails form validity
	const upgradedInput = createHtmlElementForTag(doc, 'input');
	upgradedInput.setAttribute('name', 'email');
	upgradedInput.setAttribute('required', '');
	form.appendChild(upgradedInput);
	assert.equal(form.checkValidity(), false);
	assert.equal(form.reportValidity(), false);
});
