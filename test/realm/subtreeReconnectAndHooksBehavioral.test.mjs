import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualDocument,
				setDocumentReconnectHooks,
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

const { VirtualDocument, setDocumentReconnectHooks } = mod;

describe('src/vdom/VirtualDOM.ts subtree reconnect and hooks behavioral', () => {
	test('reconnecting a flushed-removed subtree recreates host nodes, shadow root, and fires reconnect hooks', () => {
		const doc = new VirtualDocument();
		const host = doc.createElement('div');
		host.setAttribute('data-role', 'card');
		host._isCustomElementDefined = true;
		const sr = host.attachShadow({ mode: 'open' });
		const shadowText = doc.createTextNode('sr-text');
		sr.appendChild(shadowText);
		const media = doc.createElement('video');
		host.appendChild(media);
		doc.appendChild(host);

		// Remove and flush so nodes are marked _needsHostRecreate.
		doc.removeChild(host);
		doc._markPendingRemovedDestroyedOnHost();
		assert.equal(host._needsHostRecreate, true);
		assert.equal(media._needsHostRecreate, true);

		const mutations = [];
		const reconnectLog = [];
		const connectedOrder = [];
		doc.mutationSink = (m) => mutations.push(m);
		doc.customElementHooks = {
			onConnected: (el) => connectedOrder.push(el.localName),
		};
		setDocumentReconnectHooks(doc, {
			onObserveReconnect: (el) => reconnectLog.push(`observe:${el.localName}`),
			onMediaReconnect: (el) => reconnectLog.push(`media:${el.localName}`),
			onShadowSheetReconnect: (root) =>
				reconnectLog.push(`shadow:${root.nodeId}`),
		});

		doc.appendChild(host);

		assert.equal(host._needsHostRecreate, false);
		assert.equal(media._needsHostRecreate, false);
		assert.deepEqual(connectedOrder, ['div', 'video']);
		assert.deepEqual(reconnectLog, [
			'observe:div',
			'observe:video',
			'media:video',
			`shadow:${sr.nodeId}`,
		]);

		const kinds = mutations.map((m) =>
			m.kind === 'createElement' ? `create:${m.tagName}` : m.kind,
		);
		assert.ok(kinds.includes('create:div'));
		assert.ok(kinds.includes('setAttribute'));
		assert.ok(kinds.includes('customElementDefined'));
		assert.ok(kinds.includes('create:video'));
		assert.ok(kinds.includes('create:#shadow-root'));
		assert.ok(kinds.includes('createText'));
	});
});
