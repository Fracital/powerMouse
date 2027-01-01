import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { VirtualDocument } = await loadModule('src/vdom/VirtualDOM.ts');
const source = fs.readFileSync('src/vdom/VirtualDOM.ts', 'utf8');

describe('src/vdom/VirtualDOM DOMTokenList.contains fast path', () => {
	test('uses raw.includes + hasClassWhitespace and matches exact token boundaries', () => {
		assert.equal(
			source.includes(
				'if (!str || !raw.includes(str) || hasClassWhitespace(str)) return false;',
			),
			true,
		);

		const doc = new VirtualDocument('https://example.com/');
		const el = doc.createElement('div');
		assert.equal(el.classList.contains('a'), false);

		el.setAttribute('class', 'alpha beta\tgamma\ndelta foo\u00a0bar');
		assert.equal(el.classList.contains(''), false);
		assert.equal(el.classList.contains('alpha'), true);
		assert.equal(el.classList.contains('beta'), true);
		assert.equal(el.classList.contains('gamma'), true);
		assert.equal(el.classList.contains('delta'), true);
		assert.equal(el.classList.contains('alp'), false);
		assert.equal(el.classList.contains('alpha beta'), false);
		assert.equal(el.classList.contains('beta\tgamma'), false);
		assert.equal(el.classList.contains('missing'), false);
		// hasClassWhitespace falls back to CLASS_WS_RE (/\s/) for non-ASCII chars.
		assert.equal(el.classList.contains('foo\u00a0bar'), false);
	});
});
