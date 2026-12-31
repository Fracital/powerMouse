import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM';
				export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('VirtualHTMLDialogElement handles show, showModal, InvalidStateError, close, and cancelable requestClose', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	const html = createHtmlElementForTag(doc, 'html', 100);
	const body = createHtmlElementForTag(doc, 'body', 101);
	const dialog = createHtmlElementForTag(doc, 'dialog', 102);
	html.appendChild(body);
	body.appendChild(dialog);
	doc.appendChild(html);

	let closes = 0;
	dialog.addEventListener('close', () => closes++);

	dialog.show();
	assert.equal(dialog.open, true);
	assert.equal(dialog._isModalOpen, false);
	assert.throws(
		() => dialog.showModal(),
		(err) => err.name === 'InvalidStateError',
	);

	// requestClose fires cancel; preventDefault stops close.
	dialog.addEventListener(
		'cancel',
		(ev) => {
			ev.preventDefault();
		},
		{ once: true },
	);
	dialog.requestClose('canceled');
	assert.equal(dialog.open, true);
	assert.equal(closes, 0);

	// Without preventDefault, requestClose closes and sets returnValue.
	dialog.requestClose('ok');
	assert.equal(dialog.open, false);
	assert.equal(dialog.returnValue, 'ok');
	assert.equal(closes, 1);

	dialog.showModal();
	assert.equal(dialog.open, true);
	assert.equal(dialog._isModalOpen, true);
	dialog.open = false;
	assert.equal(dialog._isModalOpen, false);
});

test('VirtualHTMLDetailsElement emits toggle events and closes named group siblings', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	const html = createHtmlElementForTag(doc, 'html', 200);
	const body = createHtmlElementForTag(doc, 'body', 201);
	const d1 = createHtmlElementForTag(doc, 'details', 202);
	const d2 = createHtmlElementForTag(doc, 'details', 203);
	d1.name = 'faq';
	d2.name = 'faq';
	html.appendChild(body);
	body.appendChild(d1);
	body.appendChild(d2);
	doc.appendChild(html);

	const events = [];
	d1.addEventListener('toggle', (ev) =>
		events.push(['d1', ev.oldState, ev.newState]),
	);
	d2.addEventListener('toggle', (ev) =>
		events.push(['d2', ev.oldState, ev.newState]),
	);

	d1.open = true;
	assert.equal(d1.open, true);
	assert.equal(d2.open, false);

	d2.open = true;
	assert.equal(d1.open, false);
	assert.equal(d2.open, true);

	assert.deepEqual(events, [
		['d1', 'closed', 'open'],
		['d1', 'open', 'closed'],
		['d2', 'closed', 'open'],
	]);
});
