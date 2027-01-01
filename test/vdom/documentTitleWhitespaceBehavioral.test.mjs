import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(url);
}

test('VirtualDocument.title strips and collapses ASCII whitespace per WHATWG HTML 3.1.2', async () => {
	const { VirtualDocument } = await loadVdom();
	const doc = new VirtualDocument();
	const html = doc.createElement('html');
	const head = doc.createElement('head');
	const title = doc.createElement('title');
	title.textContent = '  Hello \t\n\r  World\f  ';
	head.appendChild(title);
	html.appendChild(head);
	doc.appendChild(html);

	assert.equal(doc.title, 'Hello World');

	// Non-ASCII whitespace (NBSP U+00A0) is preserved per ASCII whitespace rule.
	title.textContent = '\u00a0Title\u00a0\u00a0Here\u00a0';
	assert.equal(doc.title, '\u00a0Title\u00a0\u00a0Here\u00a0');

	// Setter updates the existing title element and getter collapses it.
	doc.title = '  A   B\nC  ';
	assert.equal(doc.title, 'A B C');
	assert.equal(title.textContent, '  A   B\nC  ');
});
