import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadEvents() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/mdnEvents.ts'],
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

test('VirtualKeyboardEvent.which falls back to keyCode or charCode when omitted', async () => {
	const { VirtualKeyboardEvent } = await loadEvents();

	assert.equal(
		new VirtualKeyboardEvent('keydown', { key: 'a', keyCode: 65 }).which,
		65,
	);
	assert.equal(
		new VirtualKeyboardEvent('keypress', { key: 'a', charCode: 97 }).which,
		97,
	);
	assert.equal(
		new VirtualKeyboardEvent('keydown', {
			key: 'a',
			keyCode: 65,
			charCode: 97,
		}).which,
		65,
	);
	assert.equal(
		new VirtualKeyboardEvent('keydown', { key: 'a', keyCode: 65, which: 0 })
			.which,
		0,
	);
	assert.equal(
		new VirtualKeyboardEvent('keydown', { key: 'a', keyCode: 65, which: 13 })
			.which,
		13,
	);
});
