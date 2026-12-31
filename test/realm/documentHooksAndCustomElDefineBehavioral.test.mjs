import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualDocument,
				VirtualElement,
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

const { VirtualDocument, VirtualElement } = mod;

describe('src/vdom/VirtualDOM.ts VirtualDocument hooks and custom element definition behavioral', () => {
	test('_notifyCustomElementDefined registers unknown nodes and emits createElement before customElementDefined', () => {
		const doc = new VirtualDocument();
		const mutations = [];
		doc.setMutationSink((m) => mutations.push(m));

		const constructed = new VirtualElement(doc, doc.allocateId(), 'my-widget');
		assert.equal(doc.getNodeById(constructed.nodeId), null);

		doc._notifyCustomElementDefined(constructed);
		doc._notifyCustomElementDefined(constructed);

		assert.equal(constructed._isCustomElementDefined, true);
		assert.equal(doc.getNodeById(constructed.nodeId), constructed);
		assert.deepEqual(mutations, [
			{
				kind: 'createElement',
				nodeId: constructed.nodeId,
				tagName: 'my-widget',
			},
			{ kind: 'customElementDefined', nodeId: constructed.nodeId },
		]);
	});

	test('hook setters wire callbacks, shadow roots register by connectivity, and _emitMutation bumps layout version', () => {
		const doc = new VirtualDocument();
		const attrLog = [];
		const sheetLog = [];

		doc.setGeometryReader((id) =>
			id === 1 ? { x: 0, y: 0, width: 10, height: 20 } : null,
		);
		doc.setCustomElementHooks({
			onAttributeChanged: (el, name, oldVal, newVal) => {
				attrLog.push([el.localName, name, oldVal, newVal]);
			},
		});
		doc.setShadowAdoptedStyleSheetsHook((sr) => sheetLog.push(sr.nodeId));

		const detached = doc.createElement('div');
		const detachedSr = detached.attachShadow({ mode: 'open' });
		assert.equal(doc._shadowRoots.has(detachedSr), false);

		const connected = doc.createElement('section');
		doc.appendChild(connected);
		const connectedSr = connected.attachShadow({ mode: 'open' });
		assert.equal(doc._shadowRoots.has(connectedSr), true);
		assert.equal(doc.getNodeById(connectedSr.nodeId), connectedSr);

		connectedSr.adoptedStyleSheets.push({});
		assert.deepEqual(sheetLog, [connectedSr.nodeId]);

		connected.setAttribute('data-k', 'v');
		assert.deepEqual(attrLog, [['section', 'data-k', null, 'v']]);

		const v0 = doc._layoutMutationVersion;
		doc.setMutationSink(null);
		doc._emitMutation({ kind: 'createText', nodeId: 999, data: 'x' });
		assert.equal(doc._layoutMutationVersion, v0 + 1);

		doc._tagQueryCache.set('p', []);
		doc._classQueryCache.set('a', []);
		doc._bumpSelectorCache();
		assert.equal(doc._tagQueryCache.size, 0);
		assert.equal(doc._classQueryCache.size, 0);
	});
});
