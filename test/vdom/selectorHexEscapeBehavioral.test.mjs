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

test('SelectorParser decodes CSS hex escapes in identifiers and strings', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const box = doc.createElement('div');
	const span = doc.createElement('span');
	span.id = '123';
	box.appendChild(span);

	const repl = doc.createElement('b');
	repl.id = '\ufffd';
	box.appendChild(repl);

	const esc = doc.createElement('i');
	esc.id = 'foo:bar';
	box.appendChild(esc);

	doc.appendChild(box);

	// Hex escape in ident (CSS.escape("123") -> "\\31 23").
	assert.equal(box.querySelector('#\\31 23'), span);
	assert.equal(box.querySelector('#\\00003123'), span);

	// Hex escape in quoted attribute string.
	assert.equal(box.querySelector('[id="\\31 23"]'), span);

	// Invalid code points (0, surrogate, >0x10ffff) map to U+FFFD.
	assert.equal(box.querySelector('#\\0 '), repl);
	assert.equal(box.querySelector('#\\d800 '), repl);
	assert.equal(box.querySelector('#\\110000 '), repl);

	// Non-hex escapes continue to pass through literally.
	assert.equal(box.querySelector('#foo\\:bar'), esc);
});
