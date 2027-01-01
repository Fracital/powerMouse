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

describe('src/vdom/VirtualDOM.ts HTML parser MathML namespace', () => {
	it('assigns MathML namespace to <math> and descendants, exiting at text integration points', async () => {
		const { VirtualDocument } = await loadVirtualDOM();
		const doc = new VirtualDocument({ url: 'https://example.test/' });
		const host = doc.createElement('div');
		host.innerHTML =
			'<math><mrow><mi>x</mi><mo>+</mo><mn>1</mn></mrow><mtext><b>hi</b></mtext></math>';

		const math = host.firstElementChild;
		assert.equal(math.namespaceURI, 'http://www.w3.org/1998/Math/MathML');
		const mrow = math.children[0];
		assert.equal(mrow.namespaceURI, 'http://www.w3.org/1998/Math/MathML');
		assert.equal(
			mrow.children[0].namespaceURI,
			'http://www.w3.org/1998/Math/MathML',
		);
		assert.equal(mrow.children[0].localName, 'mi');
		assert.equal(
			mrow.children[1].namespaceURI,
			'http://www.w3.org/1998/Math/MathML',
		);
		assert.equal(
			mrow.children[2].namespaceURI,
			'http://www.w3.org/1998/Math/MathML',
		);

		const mtext = math.children[1];
		assert.equal(mtext.namespaceURI, 'http://www.w3.org/1998/Math/MathML');
		assert.equal(
			mtext.firstElementChild.namespaceURI,
			'http://www.w3.org/1999/xhtml',
		);
	});
});
