import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument, VirtualMutationObserver } from './src/vdom/VirtualDOM.ts';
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

function makeDoc() {
	const doc = new VirtualDocument('https://example.com/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	return { doc, body };
}

describe('src/vdom/VirtualDOM.ts VirtualMutationObserver records and lifecycle', () => {
	test('observes childList, attributes with filter/oldValue, characterData, and subtree', () => {
		const { doc, body } = makeDoc();
		const host = doc.createElement('div');
		const child = doc.createElement('span');
		const text = doc.createTextNode('old');
		child.appendChild(text);
		host.appendChild(child);
		body.appendChild(host);

		const observer = new VirtualMutationObserver(() => {});
		observer.observe(host, {
			childList: true,
			attributes: true,
			attributeFilter: ['data-state'],
			attributeOldValue: true,
			characterData: true,
			characterDataOldValue: true,
			subtree: true,
		});

		child.setAttribute('data-state', 'open');
		child.setAttribute('data-ignored', 'yes');
		child.setAttribute('data-state', 'closed');
		text.data = 'new';
		const extra = doc.createElement('em');
		child.appendChild(extra);
		child.removeChild(extra);

		const records = observer.takeRecords();
		const attrRecs = records.filter((r) => r.type === 'attributes');
		assert.equal(attrRecs.length, 2);
		assert.equal(attrRecs[0].attributeName, 'data-state');
		assert.equal(attrRecs[0].oldValue, null);
		assert.equal(attrRecs[1].attributeName, 'data-state');
		assert.equal(attrRecs[1].oldValue, 'open');

		const charRecs = records.filter((r) => r.type === 'characterData');
		assert.equal(charRecs.length, 1);
		assert.equal(charRecs[0].target, text);
		assert.equal(charRecs[0].oldValue, 'old');

		const childRecs = records.filter((r) => r.type === 'childList');
		assert.equal(childRecs.length, 2);
		assert.equal(childRecs[0].addedNodes[0], extra);
		assert.equal(childRecs[1].removedNodes[0], extra);

		assert.equal(observer.takeRecords().length, 0);
		observer.disconnect();
		child.setAttribute('data-state', 'after-disconnect');
		assert.equal(observer.takeRecords().length, 0);
	});
});
