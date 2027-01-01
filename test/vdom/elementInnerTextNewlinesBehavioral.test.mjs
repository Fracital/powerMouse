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

test('VirtualElement.innerText converts LF, CRLF, and CR newlines to <br>', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const div = doc.createElement('div');

	div.innerText = 'line1\nline2';
	assert.equal(div.childNodes.length, 3);
	assert.equal(div.childNodes[0].nodeType, 3);
	assert.equal(div.childNodes[0].data, 'line1');
	assert.equal(div.childNodes[1].localName, 'br');
	assert.equal(div.childNodes[2].nodeType, 3);
	assert.equal(div.childNodes[2].data, 'line2');

	div.innerText = 'a\r\nb\rc';
	assert.equal(div.innerHTML, 'a<br>b<br>c');

	div.innerText = '\n';
	assert.equal(div.innerHTML, '<br>');

	div.innerText = 'plain';
	assert.equal(div.childNodes.length, 1);
	assert.equal(div.childNodes[0].data, 'plain');
});

test('VirtualHTMLElement.innerText delegates newline-to-<br> conversion', async () => {
	const result = await esbuild.build({
		stdin: {
			contents: [
				"export { VirtualDocument } from './src/vdom/VirtualDOM.ts';",
				"export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';",
			].join('\n'),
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
	const { VirtualDocument, createHtmlElementForTag } = await import(
		`data:text/javascript;base64,${code}`
	);
	const doc = new VirtualDocument();
	doc._onElementCreated = null;
	const p = createHtmlElementForTag(doc, 'p');
	p.innerText = 'line1\nline2';
	assert.equal(p.innerHTML, 'line1<br>line2');
});
