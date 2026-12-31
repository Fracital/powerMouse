import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualDocument,
				VirtualEvent,
				VirtualMutationObserver,
			} from './src/vdom/VirtualDOM.ts';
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

const { VirtualDocument, VirtualEvent, VirtualMutationObserver } = mod;

describe('src/vdom/VirtualDOM.ts VirtualDocument dispose, parseHTMLUnsafe, and subtree disconnect behavioral', () => {
	test('disconnecting a subtree clears active, pointerLock, fullscreen, and baseURI state', () => {
		const doc = new VirtualDocument({ url: 'https://example.test/start/' });
		const html = doc.createElement('html');
		const head = doc.createElement('head');
		const base = doc.createElement('base');
		base.setAttribute('href', '../base/');
		const box = doc.createElement('div');
		const sr = box.attachShadow({ mode: 'open' });
		const inner = doc.createElement('span');
		sr.appendChild(inner);

		head.appendChild(base);
		html.appendChild(head);
		html.appendChild(box);
		doc.appendChild(html);

		assert.equal(doc.baseURI, 'https://example.test/base/');

		const focusEvents = [];
		const disconnected = [];
		doc._onFocusChange = (id, focused) => focusEvents.push([id, focused]);
		doc.customElementHooks = {
			onDisconnected: (el) => disconnected.push(el.localName),
		};

		box.focus();
		doc._pointerLockElement = box;
		doc._fullscreenElement = box;
		assert.equal(doc._vdomActiveElement, box);

		html.removeChild(box);
		assert.equal(doc._vdomActiveElement, null);
		assert.equal(doc._pointerLockElement, null);
		assert.equal(doc._fullscreenElement, null);
		assert.deepEqual(focusEvents, [
			[box.nodeId, true],
			[box.nodeId, false],
		]);
		assert.deepEqual(disconnected, ['div', 'span']);

		head.removeChild(base);
		assert.equal(doc.baseURI, 'https://example.test/start/');
	});

	test('parseHTMLUnsafe parses markup and dispose clears state, inert doc, listeners, and observers', () => {
		const doc = VirtualDocument.parseHTMLUnsafe(
			'<html><head><title>Safe</title></head><body><p>ok</p></body></html>',
		);
		assert.equal(doc.url, 'about:blank');
		assert.equal(doc.title, 'Safe');
		assert.equal(doc.body?.textContent, 'ok');

		const inertDoc = doc._getTemplateContentsOwnerDocument();
		let listenerCalls = 0;
		doc.addEventListener('ping', () => {
			listenerCalls += 1;
		});
		const obs = new VirtualMutationObserver(() => {});
		obs.observe(doc, { childList: true });
		doc.adoptedStyleSheets.push({});
		doc.mutationSink = () => {};
		doc.geometryReader = () => null;
		doc._onTitleChange = () => {};
		doc._pointerLockElement = doc.body;
		doc._fullscreenElement = doc.body;

		doc.dispose();
		doc.dispose();

		assert.equal(doc.isDisposed, true);
		assert.equal(inertDoc.isDisposed, true);
		assert.equal(doc.mutationSink, null);
		assert.equal(doc.geometryReader, null);
		assert.equal(doc._onTitleChange, null);
		assert.equal(doc._pointerLockElement, null);
		assert.equal(doc._fullscreenElement, null);
		assert.equal(doc.adoptedStyleSheets.length, 0);
		assert.equal(doc._activeObserverCount, 0);

		doc.dispatchEvent(new VirtualEvent('ping'));
		assert.equal(listenerCalls, 0);
	});
});
