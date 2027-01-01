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

test('VirtualMouseEvent.button converts values as WebIDL signed 16-bit short', async () => {
	const { VirtualMouseEvent } = await loadEvents();

	assert.equal(new VirtualMouseEvent('click').button, 0);
	assert.equal(new VirtualMouseEvent('click', { button: -1 }).button, -1);
	assert.equal(new VirtualMouseEvent('click', { button: 32767 }).button, 32767);
	assert.equal(
		new VirtualMouseEvent('click', { button: 32768 }).button,
		-32768,
	);
	assert.equal(
		new VirtualMouseEvent('click', { button: 40000 }).button,
		-25536,
	);
	assert.equal(new VirtualMouseEvent('click', { button: 65536 }).button, 0);
	assert.equal(
		new VirtualMouseEvent('click', { button: Number.NaN }).button,
		0,
	);
});
