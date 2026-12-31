import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('attachShadow validates HTML namespace, allowed host tags, and custom elements', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();

	// Allowed built-in HTML tags and valid custom elements succeed.
	const div = doc.createElement('div');
	assert.equal(div.attachShadow({ mode: 'open' }).mode, 'open');
	const widget = doc.createElement('my-widget');
	assert.equal(widget.attachShadow({ mode: 'closed' }).mode, 'closed');

	// Disallowed built-in elements throw NotSupportedError.
	for (const tag of ['input', 'img', 'table', 'button', 'font-face']) {
		const el = doc.createElement(tag);
		assert.throws(
			() => el.attachShadow({ mode: 'open' }),
			(err) => err?.name === 'NotSupportedError',
		);
	}

	// Non-HTML namespace elements throw NotSupportedError.
	const svgDiv = doc.createElementNS('http://www.w3.org/2000/svg', 'div');
	assert.throws(
		() => svgDiv.attachShadow({ mode: 'open' }),
		(err) => err?.name === 'NotSupportedError',
	);
});
