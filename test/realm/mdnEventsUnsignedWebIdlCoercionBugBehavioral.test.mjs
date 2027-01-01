import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadMdnEvents() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualUIEvent,
					VirtualMouseEvent,
					VirtualKeyboardEvent,
					VirtualPointerEvent,
					VirtualWheelEvent,
					VirtualErrorEvent,
					VirtualCloseEvent,
				} from './src/vdom/mdnEvents.ts';
			`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('mdnEvents: WebIDL unsigned long and unsigned short fields wrap per spec', async () => {
	const {
		VirtualUIEvent,
		VirtualMouseEvent,
		VirtualKeyboardEvent,
		VirtualPointerEvent,
		VirtualWheelEvent,
		VirtualErrorEvent,
		VirtualCloseEvent,
	} = await loadMdnEvents();

	const err = new VirtualErrorEvent('error', { lineno: -1, colno: -2 });
	assert.equal(err.lineno, 4294967295);
	assert.equal(err.colno, 4294967294);
	assert.equal(new VirtualErrorEvent('error', { colno: 3.7 }).colno, 3);

	const close = new VirtualCloseEvent('close', { code: -1 });
	assert.equal(close.code, 65535);
	assert.equal(new VirtualCloseEvent('close', { code: 1000 }).code, 1000);

	const ui = new VirtualUIEvent('click', { detail: -1, which: -1 });
	assert.equal(ui.detail, -1);
	assert.equal(ui.which, 4294967295);

	const mouse = new VirtualMouseEvent('mousedown', { button: -1, buttons: -1 });
	assert.equal(mouse.button, -1);
	assert.equal(mouse.buttons, 65535);

	const kb = new VirtualKeyboardEvent('keydown', {
		location: -1,
		charCode: -1,
		keyCode: -1,
	});
	assert.equal(kb.location, 4294967295);
	assert.equal(kb.charCode, 4294967295);
	assert.equal(kb.keyCode, 4294967295);

	const ptr = new VirtualPointerEvent('pointermove', {
		twist: -1,
		tiltX: -10,
		tiltY: -20,
	});
	assert.equal(ptr.twist, 65535);
	assert.equal(ptr.tiltX, -10);
	assert.equal(ptr.tiltY, -20);

	const wheel = new VirtualWheelEvent('wheel', { deltaMode: -1 });
	assert.equal(wheel.deltaMode, 4294967295);
});
