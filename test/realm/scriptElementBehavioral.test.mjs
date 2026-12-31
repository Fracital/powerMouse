import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export {
				VirtualHTMLScriptElement,
				createHtmlElementForTag,
			} from './src/vdom/mdnHtmlElements.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { VirtualDocument, VirtualHTMLScriptElement, createHtmlElementForTag } =
	mod;

describe('src/vdom/mdnHtmlElements.ts VirtualHTMLScriptElement behavioral', () => {
	test('supports() reports classic, module, importmap, and rejects unknown types', () => {
		assert.equal(VirtualHTMLScriptElement.supports('classic'), true);
		assert.equal(VirtualHTMLScriptElement.supports('module'), true);
		assert.equal(VirtualHTMLScriptElement.supports('importmap'), true);
		assert.equal(VirtualHTMLScriptElement.supports('vbscript'), false);
	});

	test('reflects async force-flag, defer, noModule, src, type, text, crossOrigin, integrity, and referrerPolicy', () => {
		const doc = new VirtualDocument();
		const script = createHtmlElementForTag(doc, 'script');

		assert.equal(script.async, true);
		assert.equal(script.hasAttribute('async'), false);
		script.async = false;
		assert.equal(script.async, false);
		script.async = true;
		assert.equal(script.async, true);
		assert.equal(script.hasAttribute('async'), true);

		script.defer = true;
		script.noModule = true;
		assert.equal(script.defer, true);
		assert.equal(script.noModule, true);

		script.src = 'https://example.test/app.js';
		script.type = 'module';
		script.text = 'console.log(1);';
		script.integrity = 'sha384-xyz';
		script.referrerPolicy = 'strict-origin';
		script.crossOrigin = 'anonymous';

		assert.equal(script.src, 'https://example.test/app.js');
		assert.equal(script.type, 'module');
		assert.equal(script.text, 'console.log(1);');
		assert.equal(script.integrity, 'sha384-xyz');
		assert.equal(script.referrerPolicy, 'strict-origin');
		assert.equal(script.crossOrigin, 'anonymous');

		script.crossOrigin = null;
		assert.equal(script.crossOrigin, null);
	});
});
