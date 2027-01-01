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

describe('src/vdom/mdnHtmlElements.ts email validity and anchor protocol', () => {
	it('accepts single-label domains in input[type=email] and rejects malformed domains', async () => {
		const { VirtualDocument, createHtmlElementForTag } = await loadModules();
		const doc = new VirtualDocument({ url: 'https://example.test/' });
		const input = createHtmlElementForTag(doc, 'input');
		input.setAttribute('type', 'email');

		for (const valid of ['a@b', 'user@example.com', 'a@b.c.d']) {
			input.value = valid;
			assert.equal(
				input.validity.typeMismatch,
				false,
				`expected valid: ${valid}`,
			);
		}
		for (const invalid of ['a@', 'a@.b', 'a@b.', 'a@b..c', 'no-at']) {
			input.value = invalid;
			assert.equal(
				input.validity.typeMismatch,
				true,
				`expected invalid: ${invalid}`,
			);
		}
	});

	it('returns ":" for anchor.protocol when href is absent', async () => {
		const { VirtualDocument, createHtmlElementForTag } = await loadModules();
		const doc = new VirtualDocument({ url: 'https://example.test/' });
		const a = createHtmlElementForTag(doc, 'a');
		assert.equal(a.protocol, ':');

		a.setAttribute('href', 'https://example.org/path');
		assert.equal(a.protocol, 'https:');
	});
});
