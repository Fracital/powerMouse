import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { parseHTMLDocument } = await loadModule('src/vdom/VirtualDOM.ts');

describe('src/vdom/VirtualDOM replaceWithText empty-element fast path', () => {
	test('sets textContent on empty detached/connected elements, title, and observed nodes', () => {
		const doc = parseHTMLDocument(
			'<html><head></head><body></body></html>',
			'https://example.com/',
		);

		// Detached empty element fast path.
		const detached = doc.createElement('p');
		detached.textContent = 'hello';
		assert.equal(detached.childNodes.length, 1);
		assert.equal(detached.firstChild.parentNode, detached);
		assert.equal(detached.textContent, 'hello');

		// Empty string on empty element remains empty.
		const empty = doc.createElement('span');
		empty.textContent = '';
		assert.equal(empty.childNodes.length, 0);

		// Connected empty element fast path.
		const connected = doc.createElement('div');
		doc.body.appendChild(connected);
		connected.textContent = 'world';
		assert.equal(connected.childNodes.length, 1);
		assert.equal(connected.textContent, 'world');

		// Connected <title> notifies title change.
		const title = doc.createElement('title');
		doc.head.appendChild(title);
		title.textContent = 'New Title';
		assert.equal(doc.title, 'New Title');

		// Active MutationObserver still receives childList record for empty -> text.
		const observed = doc.createElement('div');
		doc.body.appendChild(observed);
		const records = [];
		const obs = doc.createMutationObserver((list) => records.push(...list));
		obs.observe(observed, { childList: true });
		observed.textContent = 'observed';
		records.push(...obs.takeRecords());
		assert.equal(records.length, 1);
		assert.equal(records[0].addedNodes.length, 1);
		assert.equal(records[0].removedNodes.length, 0);
		assert.equal(observed.textContent, 'observed');
		obs.disconnect();

		// Non-empty replacement still detaches previous child.
		const prev = connected.firstChild;
		connected.textContent = 'replaced';
		assert.equal(prev.parentNode, null);
		assert.equal(connected.textContent, 'replaced');
	});
});
