import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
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

const { VirtualDocument } = mod;

describe('src/vdom/VirtualDOM.ts _withDeferredUpgrades and _onInsertBatchDone behavioral', () => {
	test('_withDeferredUpgrades batches cloneNode elements once, excludes inert templates, and cleans up on throw', () => {
		const doc = new VirtualDocument();
		const root = doc.createElement('div');
		const child = doc.createElement('span');
		const tpl = doc.createElement('template');
		tpl.content.appendChild(doc.createElement('em'));
		root.append(child, tpl);

		const batches = [];
		doc._onParsedElementsReady = (els) =>
			batches.push(els.map((e) => e.localName));

		const cloned = root.cloneNode(true);
		assert.equal(cloned.childNodes.length, 2);
		assert.deepEqual(batches, [['div', 'span', 'template']]);

		// Throwing inside _withDeferredUpgrades restores depth and buffer.
		assert.throws(() => {
			doc._withDeferredUpgrades(() => {
				doc.createElement('p');
				throw new Error('boom');
			});
		}, /boom/);
		assert.equal(doc._inHtmlParseDepth, 0);
		assert.equal(doc._deferredCloneElements, null);
		assert.equal(batches.length, 2);
		assert.deepEqual(batches[1], ['p']);
	});

	test('_onInsertBatchDone fires once after all fragment attach mutations', () => {
		const doc = new VirtualDocument();
		const host = doc.createElement('div');
		doc.appendChild(host);

		const events = [];
		doc.mutationSink = (m) => {
			if (m.kind === 'append') events.push(`append:${m.childId}`);
		};
		doc._onInsertBatchDone = () => events.push('batch-done');

		const frag = doc.createDocumentFragment();
		const a = doc.createElement('a');
		const b = doc.createElement('b');
		frag.append(a, b);
		host.appendChild(frag);

		assert.deepEqual(events, [
			`append:${a.nodeId}`,
			`append:${b.nodeId}`,
			'batch-done',
		]);
		assert.equal(doc._insertBatchDepth, 0);
	});
});
