import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test('VirtualHTMLElement.cloneNode(true) clones clonable shadow roots without _onElementCreated', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	assert.equal(doc._onElementCreated, null);

	const el = createHtmlElementForTag(doc, 'div', 1);
	const sr = el.attachShadow({
		mode: 'open',
		clonable: true,
		delegatesFocus: true,
		serializable: true,
		slotAssignment: 'manual',
	});
	sr.innerHTML = '<p>ok</p>';

	const shallow = el.cloneNode(false);
	assert.equal(shallow.shadowRoot, null);

	const deep = el.cloneNode(true);
	assert.ok(deep.shadowRoot);
	assert.equal(deep.shadowRoot.mode, 'open');
	assert.equal(deep.shadowRoot.clonable, true);
	assert.equal(deep.shadowRoot.delegatesFocus, true);
	assert.equal(deep.shadowRoot.serializable, true);
	assert.equal(deep.shadowRoot.slotAssignment, 'manual');
	assert.equal(deep.shadowRoot.innerHTML, '<p>ok</p>');

	const nonClonable = createHtmlElementForTag(doc, 'div', 2);
	nonClonable.attachShadow({ mode: 'open', clonable: false }).innerHTML =
		'<span>no</span>';
	assert.equal(nonClonable.cloneNode(true).shadowRoot, null);

	const closed = createHtmlElementForTag(doc, 'div', 3);
	closed.attachShadow({ mode: 'closed', clonable: true }).innerHTML =
		'<b>secret</b>';
	const clonedClosed = closed.cloneNode(true);
	assert.equal(clonedClosed.shadowRoot, null);
	assert.ok(clonedClosed._vdomShadowRoot);
	assert.equal(clonedClosed._vdomShadowRoot.mode, 'closed');
	assert.equal(clonedClosed._vdomShadowRoot.clonable, true);
	assert.equal(clonedClosed._vdomShadowRoot.innerHTML, '<b>secret</b>');
});
