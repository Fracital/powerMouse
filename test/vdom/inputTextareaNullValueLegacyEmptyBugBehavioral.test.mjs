import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadVdom() {
	const vdomEntry = path.join(ROOT, 'src/vdom/VirtualDOM.ts');
	const htmlEntry = path.join(ROOT, 'src/vdom/mdnHtmlElements.ts');
	const result = await esbuild.build({
		stdin: {
			contents: `export { VirtualDocument } from ${JSON.stringify(vdomEntry)};\nexport { createHtmlElementForTag } from ${JSON.stringify(htmlEntry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('HTMLInputElement.value and HTMLTextAreaElement.value convert null to empty string (E2611)', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadVdom();
	const doc = new VirtualDocument();

	const input = createHtmlElementForTag(doc, 'input');
	input.value = 'initial';
	input.value = null;
	assert.equal(input.value, '');

	input.value = undefined;
	assert.equal(input.value, 'undefined');

	const email = createHtmlElementForTag(doc, 'input');
	email.setAttribute('type', 'email');
	email.value = 'a@b.example';
	email.value = null;
	assert.equal(email.value, '');

	const textarea = createHtmlElementForTag(doc, 'textarea');
	textarea.value = 'hello';
	textarea.value = null;
	assert.equal(textarea.value, '');

	textarea.value = undefined;
	assert.equal(textarea.value, 'undefined');
});
