import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('DOMTokenList.remove handles multi-token removal in place while preserving order and validation', async () => {
	const { VirtualDocument } = await loadModule();
	const doc = new VirtualDocument();
	const el = doc.createElement('div');

	// Two-token specialized path.
	el.setAttribute('class', 'a b c d');
	el.classList.remove('b', 'd');
	assert.equal(el.getAttribute('class'), 'a c');

	// Three-or-more token path with miss and duplicate.
	el.setAttribute('class', 'a b c d e');
	el.classList.remove('a', 'missing', 'c', 'e', 'c');
	assert.equal(el.getAttribute('class'), 'b d');

	// Non-string coercion.
	el.setAttribute('class', 'foo 123 bar');
	el.classList.remove(123, 'bar');
	assert.equal(el.getAttribute('class'), 'foo');

	// No-op when absent does not alter attribute.
	el.setAttribute('class', 'keep');
	el.classList.remove('x', 'y');
	assert.equal(el.getAttribute('class'), 'keep');

	// Empty token or whitespace throws even when element has no class.
	const empty = doc.createElement('span');
	assert.throws(() => empty.classList.remove('a', ''));
	assert.throws(() => empty.classList.remove('a', 'b c'));
});
