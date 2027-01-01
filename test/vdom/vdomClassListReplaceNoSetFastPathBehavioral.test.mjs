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

test('DOMTokenList.replace updates tokens in place without Set allocation and preserves spec order', async () => {
	const { VirtualDocument } = await loadModule();
	const doc = new VirtualDocument();
	const el = doc.createElement('div');

	// Simple swap.
	el.setAttribute('class', 'a b c');
	assert.equal(el.classList.replace('b', 'x'), true);
	assert.equal(el.getAttribute('class'), 'a x c');

	// Missing old token returns false.
	assert.equal(el.classList.replace('missing', 'y'), false);
	assert.equal(el.getAttribute('class'), 'a x c');

	// Same token returns true without mutation.
	assert.equal(el.classList.replace('x', 'x'), true);
	assert.equal(el.getAttribute('class'), 'a x c');

	// newToken already after oldToken keeps oldToken's slot and drops trailing duplicate.
	el.setAttribute('class', 'a b c');
	assert.equal(el.classList.replace('a', 'c'), true);
	assert.equal(el.getAttribute('class'), 'c b');

	// newToken already before oldToken keeps newToken's slot and removes oldToken.
	el.setAttribute('class', 'b a c');
	assert.equal(el.classList.replace('a', 'b'), true);
	assert.equal(el.getAttribute('class'), 'b c');

	// Invalid tokens still throw.
	assert.throws(() => el.classList.replace('', 'z'));
	assert.throws(() => el.classList.replace('b', 'bad token'));
});
