import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadVdom() {
	const entry = path.join(ROOT, 'src/vdom/VirtualDOM.ts');
	const result = await esbuild.build({
		stdin: {
			contents: `export { VirtualDocument } from ${JSON.stringify(entry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('innerHTML breaks out of MathML foreign content on HTML5 breakout tags while preserving text integration points', async () => {
	const { VirtualDocument } = await loadVdom();
	const doc = new VirtualDocument('https://example.test/');
	const HTML_NS = 'http://www.w3.org/1999/xhtml';
	const MATHML_NS = 'http://www.w3.org/1998/Math/MathML';

	// Breakout tag <div> inside <math> pops <math> and lands in XHTML namespace
	const host = doc.createElement('div');
	host.innerHTML = '<math><mi>x</mi><div>out</div></math>';
	assert.deepEqual(
		host.children.map((c) => c.tagName),
		['math', 'DIV'],
	);
	assert.equal(host.children[0].namespaceURI, MATHML_NS);
	assert.equal(host.children[1].namespaceURI, HTML_NS);
	assert.equal(host.children[1].textContent, 'out');

	// MathML text integration point <mtext> keeps <div> inside <mtext> in XHTML namespace
	const host2 = doc.createElement('div');
	host2.innerHTML = '<math><mtext><div>in</div></mtext></math>';
	assert.equal(host2.children.length, 1);
	assert.equal(host2.children[0].localName, 'math');
	const mtext = host2.children[0].children[0];
	assert.equal(mtext.localName, 'mtext');
	assert.equal(mtext.namespaceURI, MATHML_NS);
	assert.equal(mtext.children.length, 1);
	assert.equal(mtext.children[0].localName, 'div');
	assert.equal(mtext.children[0].namespaceURI, HTML_NS);
	assert.equal(mtext.children[0].textContent, 'in');

	// Nested <math> inside <mrow> also breaks out cleanly on <p>
	const host3 = doc.createElement('div');
	host3.innerHTML = '<math><mrow><p>after</p></mrow></math>';
	assert.deepEqual(
		host3.children.map((c) => c.tagName),
		['math', 'P'],
	);
	assert.equal(host3.children[1].namespaceURI, HTML_NS);
});
