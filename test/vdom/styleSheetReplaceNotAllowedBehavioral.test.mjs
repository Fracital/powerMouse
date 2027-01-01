import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';
			export { VirtualCSSStyleSheet } from './src/vdom/mdnCssomObservers.ts';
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
const { VirtualDocument, createHtmlElementForTag, VirtualCSSStyleSheet } =
	await import(
		`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
	);

test('non-constructed element stylesheets reject replaceSync and replace with NotAllowedError', async () => {
	const doc = new VirtualDocument();
	const head = createHtmlElementForTag(doc, 'head');
	doc.appendChild(head);

	const style = createHtmlElementForTag(doc, 'style');
	style.textContent = '.a { color: red; }';
	head.appendChild(style);
	const sheet = style.sheet;
	assert.ok(sheet);

	assert.throws(
		() => sheet.replaceSync('.b { color: blue; }'),
		(err) => err.name === 'NotAllowedError',
	);
	await assert.rejects(
		() => sheet.replace('.c { color: green; }'),
		(err) => err.name === 'NotAllowedError',
	);
	assert.equal(style.textContent, '.a { color: red; }');

	// Constructed stylesheets continue to allow replaceSync and replace.
	const constructed = new VirtualCSSStyleSheet();
	constructed.replaceSync('.ok { color: black; }');
	assert.equal(constructed.cssRules.length, 1);
	await constructed.replace('.ok2 { color: white; }');
	assert.equal(constructed.cssRules.length, 1);
});
