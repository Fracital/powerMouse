import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualEvent,
				VirtualEventTarget,
				parseHTMLDocument,
				parseHTMLFragment,
				serializeNode,
				serializeChildren,
				installGlobalEventHandlerProperties,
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

const {
	VirtualEvent,
	VirtualEventTarget,
	parseHTMLDocument,
	parseHTMLFragment,
	serializeNode,
	serializeChildren,
	installGlobalEventHandlerProperties,
} = mod;

describe('src/vdom/VirtualDOM.ts serialize, parse helpers, and global handlers behavioral', () => {
	test('round-trips parseHTMLDocument, parseHTMLFragment, serializeNode, and serializeChildren', () => {
		const doc = parseHTMLDocument(
			'<!DOCTYPE html><html><head><title>Hi</title></head><body><p data-k="a&b">x&lt;y</p><!--c--></body></html>',
			'https://example.test/page',
		);
		assert.equal(doc.url, 'https://example.test/page');
		assert.equal(doc.title, 'Hi');
		assert.equal(
			serializeChildren(doc.body),
			'<p data-k="a&amp;b">x&lt;y</p><!--c-->',
		);

		const frag = parseHTMLFragment('<span id="s">ok</span><i>!</i>', doc);
		assert.equal(frag.childElementCount, 2);
		assert.equal(serializeNode(frag), '<span id="s">ok</span><i>!</i>');
	});

	test('installGlobalEventHandlerProperties installs on* accessors and respects force=false', () => {
		class CustomTarget extends VirtualEventTarget {}
		const sentinel = () => 'kept';
		Object.defineProperty(CustomTarget.prototype, 'onclick', {
			value: sentinel,
			configurable: true,
			writable: true,
		});

		installGlobalEventHandlerProperties(CustomTarget.prototype, false);
		const t = new CustomTarget();
		assert.equal(t.onclick, sentinel);

		let calls = 0;
		const handler = () => {
			calls += 1;
		};
		t.onfocus = handler;
		assert.equal(t.onfocus, handler);
		t.dispatchEvent(new VirtualEvent('focus'));
		assert.equal(calls, 1);

		installGlobalEventHandlerProperties(CustomTarget.prototype, true);
		const t2 = new CustomTarget();
		assert.equal(t2.onclick, null);
		t2.onclick = handler;
		t2.dispatchEvent(new VirtualEvent('click'));
		assert.equal(calls, 2);
	});
});
