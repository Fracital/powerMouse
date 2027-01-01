import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test('VirtualElement.focus ignores non-interactive elements without tabindex', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	const div = doc.createElement('div');
	const tabDiv = doc.createElement('div');
	tabDiv.setAttribute('tabindex', '-1');
	const tabZero = doc.createElement('div');
	tabZero.setAttribute('tabindex', '0');
	const editable = doc.createElement('div');
	editable.setAttribute('contenteditable', 'true');
	const input = doc.createElement('input');
	const linkNoHref = doc.createElement('a');
	const linkWithHref = doc.createElement('a');
	linkWithHref.setAttribute('href', '#');

	for (const node of [
		div,
		tabDiv,
		tabZero,
		editable,
		input,
		linkNoHref,
		linkWithHref,
	]) {
		body.appendChild(node);
	}
	html.appendChild(body);
	doc.appendChild(html);

	// Plain div and anchor without href are not focusable.
	div.focus();
	assert.equal(doc.activeElement, body);
	linkNoHref.focus();
	assert.equal(doc.activeElement, body);

	// tabindex="-1", tabindex="0", contenteditable, input, and a[href] remain focusable.
	for (const target of [tabDiv, tabZero, editable, input, linkWithHref]) {
		target.focus();
		assert.equal(doc.activeElement, target, target.tagName);
	}
});
