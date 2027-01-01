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

test('serializeNodeTo emits text literally inside xmp, iframe, noembed, noframes, and plaintext per HTML 13.3', async () => {
	const { VirtualDocument } = await loadVdom();
	const doc = new VirtualDocument('https://example.test/');
	const raw = 'a < b & c > d';

	for (const tag of ['xmp', 'iframe', 'noembed', 'noframes', 'plaintext']) {
		const el = doc.createElement(tag);
		el.appendChild(doc.createTextNode(raw));
		assert.equal(
			el.outerHTML,
			`<${tag}>${raw}</${tag}>`,
			`rawtext element <${tag}> must not escape text`,
		);
		assert.equal(el.innerHTML, raw);
	}

	// Normal elements still escape text content
	const div = doc.createElement('div');
	div.appendChild(doc.createTextNode(raw));
	assert.equal(div.innerHTML, 'a &lt; b &amp; c &gt; d');

	// Script and style keep closing-tag escaping intact
	const script = doc.createElement('script');
	script.appendChild(doc.createTextNode('const s = "</script>";'));
	assert.equal(script.innerHTML, 'const s = "<\\/script>";');

	const style = doc.createElement('style');
	style.appendChild(doc.createTextNode('a::before { content: "</style>"; }'));
	assert.equal(style.innerHTML, 'a::before { content: "<\\/style>"; }');
});
