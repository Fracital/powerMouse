import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export {
				createHtmlElementForTag,
				bindIFrameContent,
				setDocumentIFrameResolver,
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

const {
	VirtualDocument,
	createHtmlElementForTag,
	bindIFrameContent,
	setDocumentIFrameResolver,
} = mod;

describe('src/vdom/mdnHtmlElements.ts VirtualHTMLIFrameElement behavioral', () => {
	test('reflects src, srcdoc, sandbox token list, loading enum, and allowFullscreen', () => {
		const doc = new VirtualDocument();
		const iframe = createHtmlElementForTag(doc, 'iframe');

		assert.equal(iframe.src, '');
		assert.equal(iframe.loading, 'eager');
		assert.equal(iframe.allowFullscreen, false);

		iframe.src = 'https://example.test/frame';
		iframe.srcdoc = '<p>hi</p>';
		iframe.name = 'f1';
		iframe.allow = 'fullscreen';
		iframe.width = '320';
		iframe.height = '240';
		iframe.referrerPolicy = 'no-referrer';
		iframe.loading = 'LAZY';
		iframe.allowFullscreen = true;
		iframe.sandbox = 'allow-scripts allow-same-origin';

		assert.equal(iframe.src, 'https://example.test/frame');
		assert.equal(iframe.srcdoc, '<p>hi</p>');
		assert.equal(iframe.name, 'f1');
		assert.equal(iframe.allow, 'fullscreen');
		assert.equal(iframe.width, '320');
		assert.equal(iframe.height, '240');
		assert.equal(iframe.referrerPolicy, 'no-referrer');
		assert.equal(iframe.loading, 'lazy');
		assert.equal(iframe.allowFullscreen, true);
		assert.equal(iframe.sandbox.contains('allow-scripts'), true);
		assert.equal(iframe.sandbox.supports('allow-scripts'), true);
		assert.equal(iframe.sandbox.supports('not-a-sandbox-token'), false);

		iframe.loading = 'bogus';
		assert.equal(iframe.loading, 'eager');
	});

	test('resolves contentDocument and contentWindow via direct binding and document resolver', () => {
		const doc = new VirtualDocument();
		const a = createHtmlElementForTag(doc, 'iframe');
		const b = createHtmlElementForTag(doc, 'iframe');
		assert.equal(a.contentDocument, null);
		assert.equal(a.contentWindow, null);

		const directDoc = { id: 'direct-doc' };
		const directWin = { id: 'direct-win' };
		const resolvedDoc = { id: 'resolved-doc' };
		const resolvedWin = { id: 'resolved-win' };

		bindIFrameContent(a, {
			getContentDocument: () => directDoc,
			getContentWindow: () => directWin,
		});
		setDocumentIFrameResolver(doc, () => ({
			getContentDocument: () => resolvedDoc,
			getContentWindow: () => resolvedWin,
		}));

		assert.equal(a.contentDocument, directDoc);
		assert.equal(a.contentWindow, directWin);
		assert.equal(b.contentDocument, resolvedDoc);
		assert.equal(b.contentWindow, resolvedWin);
	});
});
