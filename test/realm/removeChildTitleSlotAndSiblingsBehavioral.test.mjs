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

describe('src/vdom/VirtualDOM.ts removeChild title, slotchange, sibling links, and empty reset behavioral', () => {
	test('removeChild updates sibling links, notifies title/observer, and resets empty childNodes', () => {
		const doc = new VirtualDocument();
		const html = doc.createElement('html');
		const head = doc.createElement('head');
		const body = doc.createElement('body');
		html.append(head, body);
		doc.appendChild(html);

		const titles = [];
		doc._onTitleChange = (t) => titles.push(t);
		const titleEl = doc.createElement('title');
		head.appendChild(titleEl);
		const titleText = doc.createTextNode('Old Title');
		titleEl.appendChild(titleText);

		titleEl.removeChild(titleText);
		assert.deepEqual(titles, ['Old Title', '']);
		assert.equal(Object.isFrozen(titleEl._childNodes), true);

		// Sibling links + MutationRecord previousSibling/nextSibling.
		const wrap = doc.createElement('div');
		const a = doc.createElement('a');
		const b = doc.createElement('b');
		const c = doc.createElement('c');
		wrap.append(a, b, c);
		body.appendChild(wrap);

		const obs = new VirtualMutationObserver(() => {});
		obs.observe(wrap, { childList: true });
		wrap.removeChild(b);

		const recs = obs.takeRecords();
		assert.equal(recs.length, 1);
		assert.equal(recs[0].removedNodes[0], b);
		assert.equal(recs[0].previousSibling, a);
		assert.equal(recs[0].nextSibling, c);
		assert.equal(a.nextSibling, c);
		assert.equal(c.previousSibling, a);

		// Removing the last children via _removeAllChildren empties in reverse order.
		wrap._removeAllChildren();
		assert.equal(wrap.childNodes.length, 0);
		assert.equal(Object.isFrozen(wrap._childNodes), true);
	});
});
