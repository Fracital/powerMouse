import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const built = await esbuild.build({
	entryPoints: ['src/vdom/VirtualDOM.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { VirtualDocument } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('DOMTokenList add/remove/toggle direct attrs fast path preserves exact behavior', () => {
	const doc = new VirtualDocument();
	const el = doc.createElement('div');

	// Empty class attribute paths
	assert.equal(el.classList.contains('a'), false);
	el.classList.remove('a');
	assert.equal(el.getAttribute('class'), null);
	assert.equal(el.classList.toggle('a', false), false);
	assert.equal(el.getAttribute('class'), null);

	// Single-token exact-match paths (raw === str)
	el.classList.add('active');
	assert.equal(el.getAttribute('class'), 'active');
	el.classList.add('active');
	assert.equal(el.getAttribute('class'), 'active');
	assert.equal(el.classList.toggle('active', true), true);
	assert.equal(el.getAttribute('class'), 'active');
	assert.equal(el.classList.toggle('active', false), false);
	assert.equal(el.getAttribute('class'), null);

	el.classList.add('solo');
	assert.equal(el.classList.toggle('solo'), false);
	assert.equal(el.getAttribute('class'), null);
	assert.equal(el.classList.toggle('solo'), true);
	assert.equal(el.getAttribute('class'), 'solo');
	el.classList.remove('solo');
	assert.equal(el.getAttribute('class'), null);

	// Multi-token paths + substring non-match
	el.classList.add('btn');
	el.classList.add('btn-primary');
	assert.equal(el.getAttribute('class'), 'btn btn-primary');
	el.classList.remove('primary');
	assert.equal(el.getAttribute('class'), 'btn btn-primary');
	el.classList.add('btn');
	assert.equal(el.getAttribute('class'), 'btn btn-primary');
	assert.equal(el.classList.toggle('btn', true), true);
	assert.equal(el.classList.toggle('btn-primary', false), false);
	assert.equal(el.getAttribute('class'), 'btn');

	// Non-string coercion and validation errors
	el.classList.add(String(123));
	el.classList.remove(123);
	assert.equal(el.getAttribute('class'), 'btn');
	assert.equal(el.classList.toggle(123, true), true);
	assert.equal(el.classList.contains('123'), true);
	assert.throws(() => el.classList.add(''), /SyntaxError|must not be empty/);
	assert.throws(
		() => el.classList.remove('a b'),
		/InvalidCharacterError|space/,
	);
	assert.throws(
		() => el.classList.toggle('a\tb'),
		/InvalidCharacterError|space/,
	);
});
