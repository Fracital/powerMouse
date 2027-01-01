import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const vdomEntry = path.resolve('src/vdom/VirtualDOM.ts');
	const htmlEntry = path.resolve('src/vdom/mdnHtmlElements.ts');
	const res = await esbuild.build({
		stdin: {
			contents: `export { VirtualDocument } from ${JSON.stringify(vdomEntry)};\nexport { createHtmlElementForTag } from ${JSON.stringify(htmlEntry)};`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = res.outputFiles[0].text;
	const b64 = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/vdom/mdnHtmlElements.ts VirtualHTMLTextAreaElement.setRangeText()', () => {
	it('replaces the active selection with 1-arg form and supports all selection modes', async () => {
		const { VirtualDocument, createHtmlElementForTag } = await loadModules();
		const doc = new VirtualDocument({ url: 'https://example.test/' });
		const ta = createHtmlElementForTag(doc, 'textarea');

		ta.value = 'hello world';
		ta.setSelectionRange(6, 11);
		ta.setRangeText('stomp');
		assert.equal(ta.value, 'hello stomp');
		assert.equal(ta.selectionStart, 6);
		assert.equal(ta.selectionEnd, 11);

		ta.setRangeText('HI', 0, 5, 'select');
		assert.equal(ta.value, 'HI stomp');
		assert.equal(ta.selectionStart, 0);
		assert.equal(ta.selectionEnd, 2);

		ta.setRangeText('!!', 8, 8, 'start');
		assert.equal(ta.value, 'HI stomp!!');
		assert.equal(ta.selectionStart, 8);
		assert.equal(ta.selectionEnd, 8);

		ta.setRangeText('?', 10, 10, 'end');
		assert.equal(ta.value, 'HI stomp!!?');
		assert.equal(ta.selectionStart, 11);
		assert.equal(ta.selectionEnd, 11);

		// preserve shifts selection after the replaced range by delta.
		ta.value = 'abcdef';
		ta.setSelectionRange(4, 6);
		ta.setRangeText('1234', 1, 2, 'preserve');
		assert.equal(ta.value, 'a1234cdef');
		assert.equal(ta.selectionStart, 7);
		assert.equal(ta.selectionEnd, 9);

		assert.throws(
			() => ta.setRangeText('x', 5, 2),
			(err) => err.name === 'IndexSizeError',
		);
	});
});
