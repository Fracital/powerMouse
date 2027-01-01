import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVDOM() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('toggleAttribute validates qualifiedName before checking force or presence', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const div = doc.createElement('div');

	// Invalid names throw InvalidCharacterError even when force is false.
	assert.throws(
		() => div.toggleAttribute('bad name', false),
		(err) => err.name === 'InvalidCharacterError',
	);
	assert.throws(
		() => div.toggleAttribute('', false),
		(err) => err.name === 'InvalidCharacterError',
	);

	// Valid toggle and forced add/remove still work.
	assert.equal(div.toggleAttribute('hidden'), true);
	assert.equal(div.hasAttribute('hidden'), true);
	assert.equal(div.toggleAttribute('hidden', true), true);
	assert.equal(div.toggleAttribute('hidden'), false);
	assert.equal(div.hasAttribute('hidden'), false);
	assert.equal(div.toggleAttribute('hidden', false), false);
});
