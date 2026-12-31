import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualDocument,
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

const { VirtualDocument, VirtualMutationObserver } = mod;

describe('src/vdom/VirtualDOM.ts notifyObservers merge, filter, oldValue, and exposed target behavioral', () => {
	test('same observer on target and ancestor deduplicates records and merges attributeOldValue', () => {
		const doc = new VirtualDocument();
		const parent = doc.createElement('div');
		const child = doc.createElement('span');
		child.setAttribute('data-a', 'v0');
		parent.appendChild(child);
		doc.appendChild(parent);

		const observer = new VirtualMutationObserver(() => {});
		observer.observe(child, { attributes: true, attributeOldValue: false });
		observer.observe(parent, {
			subtree: true,
			attributes: true,
			attributeOldValue: true,
			attributeFilter: ['data-a'],
		});

		child.setAttribute('data-a', 'v1');
		child.setAttribute('data-b', 'ignore-on-parent');
		const records = observer.takeRecords();

		assert.equal(records.length, 2);
		assert.equal(records[0].target, child);
		assert.equal(records[0].attributeName, 'data-a');
		assert.equal(records[0].oldValue, 'v0');
		assert.equal(records[1].attributeName, 'data-b');
		assert.equal(records[1].oldValue, null);
		observer.disconnect();
	});

	test('characterDataOldValue, _exposedDocument target mapping, and disposed document suppression', () => {
		const doc = new VirtualDocument();
		const exposedDoc = { isExposed: true };
		doc._exposedDocument = exposedDoc;

		const text = doc.createTextNode('old');
		const textObsNoOld = new VirtualMutationObserver(() => {});
		const textObsWithOld = new VirtualMutationObserver(() => {});
		textObsNoOld.observe(text, { characterData: true });
		textObsWithOld.observe(text, {
			characterData: true,
			characterDataOldValue: true,
		});

		text.data = 'new';
		assert.equal(textObsNoOld.takeRecords()[0].oldValue, null);
		assert.equal(textObsWithOld.takeRecords()[0].oldValue, 'old');

		const docObs = new VirtualMutationObserver(() => {});
		docObs.observe(doc, { childList: true });
		const el = doc.createElement('div');
		doc.appendChild(el);
		assert.equal(docObs.takeRecords()[0].target, exposedDoc);

		// setAttribute and removeAttribute must also use internal _ownerDocument.
		const attrObs = new VirtualMutationObserver(() => {});
		attrObs.observe(el, { attributes: true, attributeOldValue: true });
		el.setAttribute('data-k', '1');
		el.removeAttribute('data-k');
		assert.equal(attrObs.takeRecords().length, 2);

		doc.dispose();
		text.data = 'after-dispose';
		assert.equal(textObsWithOld.takeRecords().length, 0);
	});
});
