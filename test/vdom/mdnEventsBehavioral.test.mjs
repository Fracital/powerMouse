import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualMouseEvent,
					VirtualKeyboardEvent,
					VirtualPointerEvent,
					VirtualWheelEvent,
					VirtualMessageEvent,
					VirtualErrorEvent,
					VirtualCloseEvent,
					VirtualProgressEvent,
					VirtualStorageEvent,
					VirtualHashChangeEvent,
					VirtualPopStateEvent,
				} from './src/vdom/mdnEvents.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('mdnEvents Mouse, Keyboard, Pointer, and Wheel events expose init fields and modifiers', async () => {
	const {
		VirtualMouseEvent,
		VirtualKeyboardEvent,
		VirtualPointerEvent,
		VirtualWheelEvent,
	} = await loadModule();

	const mouse = new VirtualMouseEvent('click', {
		clientX: 120,
		clientY: 80,
		button: 2,
		buttons: 2,
		ctrlKey: true,
		altKey: true,
	});
	assert.equal(mouse.clientX, 120);
	assert.equal(mouse.clientY, 80);
	assert.equal(mouse.button, 2);
	assert.equal(mouse.buttons, 2);
	assert.equal(mouse.getModifierState('Control'), true);
	assert.equal(mouse.getModifierState('Alt'), true);
	assert.equal(mouse.getModifierState('Shift'), false);

	const key = new VirtualKeyboardEvent('keydown', {
		key: 'a',
		code: 'KeyA',
		shiftKey: true,
		repeat: true,
	});
	assert.equal(key.key, 'a');
	assert.equal(key.code, 'KeyA');
	assert.equal(key.repeat, true);
	assert.equal(key.getModifierState('Shift'), true);
	assert.equal(key.location, 0);

	const ptr = new VirtualPointerEvent('pointerdown', {
		pointerId: 7,
		pointerType: 'touch',
		pressure: 0.5,
		isPrimary: true,
	});
	assert.equal(ptr.pointerId, 7);
	assert.equal(ptr.pointerType, 'touch');
	assert.equal(ptr.pressure, 0.5);
	assert.equal(ptr.isPrimary, true);
	assert.equal(Array.isArray(ptr.getCoalescedEvents()), true);

	const wheel = new VirtualWheelEvent('wheel', {
		deltaX: 10,
		deltaY: -20,
		deltaMode: 1,
	});
	assert.equal(wheel.deltaX, 10);
	assert.equal(wheel.deltaY, -20);
	assert.equal(wheel.deltaZ, 0);
	assert.equal(wheel.deltaMode, 1);
});

test('mdnEvents Message, Error, Close, Progress, Storage, HashChange, and PopState events', async () => {
	const {
		VirtualMessageEvent,
		VirtualErrorEvent,
		VirtualCloseEvent,
		VirtualProgressEvent,
		VirtualStorageEvent,
		VirtualHashChangeEvent,
		VirtualPopStateEvent,
	} = await loadModule();

	const msg = new VirtualMessageEvent('message', {
		data: { ok: true },
		origin: 'https://example.test',
		lastEventId: 'e1',
	});
	assert.deepEqual(msg.data, { ok: true });
	assert.equal(msg.origin, 'https://example.test');
	assert.equal(msg.lastEventId, 'e1');

	const err = new VirtualErrorEvent('error', {
		message: 'boom',
		filename: 'app.js',
		lineno: 12,
		colno: 4,
	});
	assert.equal(err.message, 'boom');
	assert.equal(err.filename, 'app.js');
	assert.equal(err.lineno, 12);
	assert.equal(err.colno, 4);

	const close = new VirtualCloseEvent('close', {
		wasClean: true,
		code: 1000,
		reason: 'done',
	});
	assert.equal(close.wasClean, true);
	assert.equal(close.code, 1000);
	assert.equal(close.reason, 'done');

	const prog = new VirtualProgressEvent('progress', {
		lengthComputable: true,
		loaded: 50,
		total: 100,
	});
	assert.equal(prog.lengthComputable, true);
	assert.equal(prog.loaded, 50);
	assert.equal(prog.total, 100);

	const storage = new VirtualStorageEvent('storage', {
		key: 'k',
		oldValue: 'a',
		newValue: 'b',
		url: 'https://example.test/',
	});
	assert.equal(storage.key, 'k');
	assert.equal(storage.oldValue, 'a');
	assert.equal(storage.newValue, 'b');

	const hash = new VirtualHashChangeEvent('hashchange', {
		oldURL: 'https://example.test/#1',
		newURL: 'https://example.test/#2',
	});
	assert.equal(hash.oldURL, 'https://example.test/#1');
	assert.equal(hash.newURL, 'https://example.test/#2');

	const pop = new VirtualPopStateEvent('popstate', { state: { step: 2 } });
	assert.deepEqual(pop.state, { step: 2 });
});
