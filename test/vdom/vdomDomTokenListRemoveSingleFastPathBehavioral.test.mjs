import assert from 'node:assert/strict';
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

describe('src/vdom/VirtualDOM DOMTokenList removeSingleValidated fast path', () => {
	test('preserves ASCII whitespace, dedupe, ordering, and class removal semantics', () => {
		const doc = new VirtualDocument('https://example.com/');
		const el = doc.createElement('div');

		// Sole token fast path sets class attribute to empty string.
		el.setAttribute('class', 'only');
		el.classList.remove('only');
		assert.equal(el.hasAttribute('class'), true);
		assert.equal(el.getAttribute('class'), '');

		// Duplicate-only target also sets class attribute to empty string.
		el.setAttribute('class', '  dup\tdup\ndup\fdup\rdup  ');
		el.classList.remove('dup');
		assert.equal(el.hasAttribute('class'), true);
		assert.equal(el.getAttribute('class'), '');

		// Trailing, middle, and leading removals preserve order and deduplicate.
		el.setAttribute(
			'class',
			'alpha  beta\talpha gamma\nbeta delta\r\ngamma\falpha',
		);
		el.classList.remove('gamma');
		assert.equal(el.getAttribute('class'), 'alpha beta delta');

		el.classList.remove('delta');
		assert.equal(el.getAttribute('class'), 'alpha beta');

		el.classList.remove('alpha');
		assert.equal(el.getAttribute('class'), 'beta');

		// Substring tokens are not removed.
		el.setAttribute('class', 'foobar foo bar foobaz');
		el.classList.remove('foo');
		assert.equal(el.getAttribute('class'), 'foobar bar foobaz');

		// Toggle paths reuse the updated signature.
		assert.equal(el.classList.toggle('bar', false), false);
		assert.equal(el.getAttribute('class'), 'foobar foobaz');
		assert.equal(el.classList.toggle('foobar'), false);
		assert.equal(el.getAttribute('class'), 'foobaz');
		assert.equal(el.classList.toggle('foobaz'), false);
		assert.equal(el.hasAttribute('class'), true);
		assert.equal(el.getAttribute('class'), '');

		// NBSP is not WHATWG ASCII whitespace so it stays inside the token.
		el.setAttribute('class', 'a\u00a0b c');
		el.classList.remove('c');
		assert.equal(el.getAttribute('class'), 'a\u00a0b');

		el.setAttribute('class', 'caf\u00e9  caf\u00e9  drop');
		el.classList.remove('drop');
		assert.equal(el.getAttribute('class'), 'caf\u00e9');
	});
});
