import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadDomCss() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { CDPBridge } from './src/devtools/CDPBridge.ts';
				export { registerDomCssDomains } from './src/devtools/domains/domCss.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('DOM and CSS domains manage node attributes, stylesheets, computed styles, mutation events, and dispose', async () => {
	const { CDPBridge, registerDomCssDomains } = await loadDomCss();
	const bridge = new CDPBridge();
	const events = [];
	bridge.onEvent((ev) => events.push(ev));

	const attrs = new Map([['id', 'hero']]);
	const child = {
		nodeId: 2,
		nodeType: 1,
		nodeName: 'DIV',
		localName: 'div',
		attributes: attrs,
		childNodes: [],
		style: { color: 'red' },
		setAttribute(k, v) {
			attrs.set(k, v);
		},
		removeAttribute(k) {
			attrs.delete(k);
		},
	};
	const root = {
		nodeId: 1,
		nodeType: 9,
		nodeName: '#document',
		childNodes: [child],
	};
	child.parentNode = root;

	let sheetText = 'div { color: red; }';
	let emitMutation;
	let unsubscribed = 0;

	const reg = registerDomCssDomains(bridge, {
		documentURL: 'https://example.test/',
		root,
		getComputedStyle: () => ({ color: 'rgb(255, 0, 0)' }),
		getStyleSheets: () => [
			{
				styleSheetId: 'ss-1',
				sourceURL: 'https://example.test/style.css',
				text: sheetText,
				setText(next) {
					sheetText = next;
				},
			},
		],
		getStyleSheetText: (id) => (id === 'ss-1' ? sheetText : null),
		setStyleSheetText: (id, next) => {
			if (id === 'ss-1') sheetText = next;
		},
		subscribe(fn) {
			emitMutation = fn;
			return () => {
				unsubscribed++;
			};
		},
	});

	await bridge.handleRawMessage(
		JSON.stringify({ id: 1, method: 'DOM.enable' }),
	);
	const docRes = await bridge.handleRawMessage(
		JSON.stringify({ id: 2, method: 'DOM.getDocument', params: { depth: 2 } }),
	);
	assert.equal(docRes.result.root.nodeId, 1);
	const childId = docRes.result.root.children[0].nodeId;

	await bridge.handleRawMessage(
		JSON.stringify({
			id: 3,
			method: 'DOM.setAttributeValue',
			params: { nodeId: childId, name: 'data-x', value: '1' },
		}),
	);
	assert.equal(attrs.get('data-x'), '1');

	await bridge.handleRawMessage(
		JSON.stringify({
			id: 4,
			method: 'DOM.removeAttribute',
			params: { nodeId: childId, name: 'data-x' },
		}),
	);
	assert.equal(attrs.has('data-x'), false);

	const comp = await bridge.handleRawMessage(
		JSON.stringify({
			id: 5,
			method: 'CSS.getComputedStyleForNode',
			params: { nodeId: childId },
		}),
	);
	assert.deepEqual(comp.result.computedStyle, [
		{ name: 'color', value: 'rgb(255, 0, 0)' },
	]);

	await bridge.handleRawMessage(
		JSON.stringify({
			id: 6,
			method: 'CSS.setStyleTexts',
			params: {
				edits: [
					{
						styleSheetId: 'ss-1',
						range: {
							startLine: 0,
							startColumn: 0,
							endLine: 0,
							endColumn: 19,
						},
						text: 'div { color: blue; }',
					},
				],
			},
		}),
	);
	const gotText = await bridge.handleRawMessage(
		JSON.stringify({
			id: 7,
			method: 'CSS.getStyleSheetText',
			params: { styleSheetId: 'ss-1' },
		}),
	);
	assert.equal(gotText.result.text, 'div { color: blue; }');

	emitMutation({
		type: 'attributeModified',
		node: child,
		name: 'class',
		value: 'active',
	});
	assert.ok(events.some((e) => e.method === 'DOM.attributeModified'));

	reg.dispose();
	assert.equal(unsubscribed, 1);
	bridge.dispose();
});
