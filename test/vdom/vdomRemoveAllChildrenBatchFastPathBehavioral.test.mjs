import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { parseHTMLDocument } from './src/vdom/VirtualDOM.ts';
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

test('_removeAllChildren batched teardown clears links, idIndex, caches, and emits mutations in reverse order', async () => {
	const { parseHTMLDocument } = await loadVdom();
	let items = '';
	for (let i = 0; i < 20; i++) {
		items += `<li id="item-${i}" class="row">Item ${i}</li>`;
	}
	const doc = parseHTMLDocument(
		`<!doctype html><html><body><ul id="list">${items}</ul></body></html>`,
		'https://example.com/',
	);
	const list = doc.getElementById('list');
	const first = doc.getElementById('item-0');
	const last = doc.getElementById('item-19');
	assert.equal(doc.getElementsByClassName('row').length, 20);

	const events = [];
	doc.setMutationSink((ev) => {
		if (ev.kind === 'remove') events.push(ev.childId);
	});

	list.replaceChildren();
	assert.equal(list.childNodes.length, 0);
	assert.equal(doc.getElementById('item-0'), null);
	assert.equal(doc.getElementById('item-19'), null);
	assert.equal(doc.getElementsByClassName('row').length, 0);
	assert.equal(first.parentNode, null);
	assert.equal(first.nextSibling, null);
	assert.equal(last.parentNode, null);
	assert.equal(last.previousSibling, null);
	assert.equal(events.length, 20);
	assert.equal(events[0], last.nodeId);
	assert.equal(events[19], first.nodeId);
});
