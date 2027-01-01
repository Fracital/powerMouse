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

test('malformed pseudo-element selectors throw SyntaxError across selector APIs', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const div = doc.createElement('div');
	doc.appendChild(div);

	for (const sel of [':::invalid', '::', '::(x)']) {
		assert.throws(() => div.matches(sel), SyntaxError, sel);
		assert.throws(() => doc.querySelector(sel), SyntaxError, sel);
		assert.throws(() => doc.querySelectorAll(sel), SyntaxError, sel);
		assert.throws(() => div.closest(sel), SyntaxError, sel);
	}

	// Valid pseudo-elements still parse cleanly and do not match elements directly.
	assert.equal(div.matches('::before'), false);
	assert.equal(doc.querySelector('div::after'), null);
});
