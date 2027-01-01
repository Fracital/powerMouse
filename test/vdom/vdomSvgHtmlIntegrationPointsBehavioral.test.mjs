import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const entry = path.resolve('src/vdom/VirtualDOM.ts');
	const res = await esbuild.build({
		stdin: {
			contents: `export { VirtualDocument } from ${JSON.stringify(entry)};`,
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

describe('src/vdom/VirtualDOM.ts SVG HTML integration points', () => {
	it('switches to XHTML namespace inside foreignObject, desc, and title without breaking out of <svg>', async () => {
		const { VirtualDocument } = await loadVirtualDOM();
		const doc = new VirtualDocument({ url: 'https://example.test/' });
		const host = doc.createElement('div');
		host.innerHTML =
			'<svg><foreignObject><div>a</div></foreignObject><desc><div>b</div></desc><title><div>c</div></title></svg>';

		assert.equal(host.children.length, 1);
		const svg = host.firstElementChild;
		assert.equal(svg.namespaceURI, 'http://www.w3.org/2000/svg');
		assert.equal(svg.children.length, 3);

		for (const [idx, tag, text] of [
			[0, 'foreignObject', 'a'],
			[1, 'desc', 'b'],
			[2, 'title', 'c'],
		]) {
			const pt = svg.children[idx];
			assert.equal(pt.localName, tag);
			assert.equal(pt.namespaceURI, 'http://www.w3.org/2000/svg');
			const inner = pt.firstElementChild;
			assert.equal(inner.namespaceURI, 'http://www.w3.org/1999/xhtml');
			assert.equal(inner.textContent, text);
		}
	});
});
