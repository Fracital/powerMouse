import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadHtmlAndVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('VirtualHTMLDialogElement supports showModal, close with returnValue, and close event', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadHtmlAndVdom();
	const doc = new VirtualDocument();
	const dialog = createHtmlElementForTag(doc, 'dialog');

	let closedCount = 0;
	dialog.addEventListener('close', () => {
		closedCount++;
	});

	assert.equal(dialog.open, false);
	dialog.showModal();
	assert.equal(dialog.open, true);
	dialog.close('ok');
	assert.equal(dialog.open, false);
	assert.equal(dialog.returnValue, 'ok');
	assert.equal(closedCount, 1);

	dialog.close('ignored');
	assert.equal(closedCount, 1);
});

test('VirtualHTMLTemplateElement and VirtualHTMLButtonElement reflect content/innerHTML and type', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadHtmlAndVdom();
	const doc = new VirtualDocument();

	const tpl = createHtmlElementForTag(doc, 'template');
	tpl.innerHTML = '<span>hi</span>';
	assert.equal(tpl.content.childNodes.length, 1);
	assert.equal(tpl.innerHTML, '<span>hi</span>');

	const btn = createHtmlElementForTag(doc, 'button');
	assert.equal(btn.type, 'submit');
	btn.setAttribute('type', 'bogus');
	assert.equal(btn.type, 'submit');
	btn.setAttribute('type', 'BUTTON');
	assert.equal(btn.type, 'button');
});

test('VirtualHTMLTableElement and VirtualHTMLMediaElement handle rows/thead and volume/defaultMuted', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadHtmlAndVdom();
	const doc = new VirtualDocument();

	const table = createHtmlElementForTag(doc, 'table');
	const h1 = table.createTHead();
	const h2 = table.createTHead();
	assert.equal(h1, h2);
	const row = table.insertRow(-1);
	assert.equal(row.tagName, 'TR');
	assert.equal(table.rows.length, 1);
	table.deleteRow(0);
	assert.equal(table.rows.length, 0);
	assert.throws(
		() => table.deleteRow(5),
		(err) => err && err.name === 'IndexSizeError',
	);
	table.deleteTHead();
	assert.equal(table.tHead, null);

	const media = createHtmlElementForTag(doc, 'audio');
	assert.equal(media.volume, 1);
	assert.throws(
		() => {
			media.volume = -0.1;
		},
		(err) => err && err.name === 'IndexSizeError',
	);
	assert.throws(
		() => {
			media.volume = 1.5;
		},
		(err) => err && err.name === 'IndexSizeError',
	);
	assert.throws(() => {
		media.volume = NaN;
	}, TypeError);
	media.defaultMuted = true;
	assert.equal(media.hasAttribute('muted'), true);
	assert.equal(media.defaultMuted, true);
});
