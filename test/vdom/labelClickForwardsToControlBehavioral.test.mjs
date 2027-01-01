import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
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
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test('label.click() forwards activation to its control unless prevented or disabled', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	let id = 1;
	const el = (tag) => createHtmlElementForTag(doc, tag, id++);

	const root = el('div');
	const label = el('label');
	label.htmlFor = 'agree';
	const checkbox = el('input');
	checkbox.type = 'checkbox';
	checkbox.id = 'agree';
	root.appendChild(label);
	root.appendChild(checkbox);
	doc.appendChild(root);

	assert.equal(label.control, checkbox);
	assert.equal(checkbox.checked, false);

	// Forwards click to associated checkbox.
	label.click();
	assert.equal(checkbox.checked, true);

	// Canceled label click does not activate control.
	const cancel = (e) => e.preventDefault();
	label.addEventListener('click', cancel);
	label.click();
	assert.equal(checkbox.checked, true);
	label.removeEventListener('click', cancel);

	// Disabled control is not activated.
	checkbox.disabled = true;
	label.click();
	assert.equal(checkbox.checked, true);
	checkbox.disabled = false;

	// Wrapping label also forwards click to its descendant control.
	const wrapLabel = el('label');
	const wrapCheck = el('input');
	wrapCheck.type = 'checkbox';
	wrapLabel.appendChild(wrapCheck);
	root.appendChild(wrapLabel);
	wrapLabel.click();
	assert.equal(wrapCheck.checked, true);
});
