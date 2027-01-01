import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadMdnEvents() {
	const out = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/mdnEvents.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

test('mdnEvents handles null init, modifier states, and coordinates for UI/Mouse/Keyboard/Wheel events', async () => {
	const {
		VirtualUIEvent,
		VirtualMouseEvent,
		VirtualKeyboardEvent,
		VirtualWheelEvent,
	} = await loadMdnEvents();

	const ui = new VirtualUIEvent('resize', null);
	assert.equal(ui.type, 'resize');
	assert.equal(ui.detail, 0);
	assert.equal(ui.view, null);

	const mouse = new VirtualMouseEvent('click', {
		clientX: 12,
		clientY: 34,
		ctrlKey: true,
		shiftKey: true,
		button: 2,
		buttons: 2,
	});
	assert.equal(mouse.clientX, 12);
	assert.equal(mouse.clientY, 34);
	assert.equal(mouse.button, 2);
	assert.equal(mouse.getModifierState('Control'), true);
	assert.equal(mouse.getModifierState('Shift'), true);
	assert.equal(mouse.getModifierState('Alt'), false);

	const kb = new VirtualKeyboardEvent('keydown', {
		key: 'Enter',
		code: 'Enter',
		altKey: true,
		repeat: true,
	});
	assert.equal(kb.key, 'Enter');
	assert.equal(kb.code, 'Enter');
	assert.equal(kb.repeat, true);
	assert.equal(kb.getModifierState('Alt'), true);

	const wheel = new VirtualWheelEvent('wheel', {
		deltaX: 1.5,
		deltaY: -120,
		deltaMode: 1,
	});
	assert.equal(wheel.deltaX, 1.5);
	assert.equal(wheel.deltaY, -120);
	assert.equal(wheel.deltaMode, 1);
});

test('mdnEvents handles Message/Close/Error/Progress/Storage/HashChange/PopState/Submit defaults and coercion', async () => {
	const {
		VirtualMessageEvent,
		VirtualCloseEvent,
		VirtualErrorEvent,
		VirtualProgressEvent,
		VirtualStorageEvent,
		VirtualHashChangeEvent,
		VirtualPopStateEvent,
		VirtualSubmitEvent,
	} = await loadMdnEvents();

	const msg = new VirtualMessageEvent('message', {
		data: { ok: true },
		origin: 'https://a.test',
		lastEventId: '42',
	});
	assert.deepEqual(msg.data, { ok: true });
	assert.equal(msg.origin, 'https://a.test');
	assert.equal(msg.lastEventId, '42');
	assert.equal(msg.ports.length, 0);

	const close = new VirtualCloseEvent('close', null);
	assert.equal(close.wasClean, false);
	assert.equal(close.code, 0);
	assert.equal(close.reason, '');

	const err = new VirtualErrorEvent('error', {
		message: 'boom',
		filename: 'app.js',
		lineno: 10,
		colno: 4,
	});
	assert.equal(err.message, 'boom');
	assert.equal(err.filename, 'app.js');
	assert.equal(err.lineno, 10);
	assert.equal(err.colno, 4);

	const prog = new VirtualProgressEvent('progress', {
		lengthComputable: true,
		loaded: 128,
		total: 512,
	});
	assert.equal(prog.lengthComputable, true);
	assert.equal(prog.loaded, 128);
	assert.equal(prog.total, 512);

	const storage = new VirtualStorageEvent('storage', {
		key: 'k',
		oldValue: 'a',
		newValue: 'b',
		url: 'https://a.test/',
	});
	assert.equal(storage.key, 'k');
	assert.equal(storage.oldValue, 'a');
	assert.equal(storage.newValue, 'b');

	const hash = new VirtualHashChangeEvent('hashchange', {
		oldURL: 'https://a.test/#1',
		newURL: 'https://a.test/#2',
	});
	assert.equal(hash.oldURL, 'https://a.test/#1');
	assert.equal(hash.newURL, 'https://a.test/#2');

	const pop = new VirtualPopStateEvent('popstate', { state: { p: 1 } });
	assert.deepEqual(pop.state, { p: 1 });

	const submit = new VirtualSubmitEvent('submit', null);
	assert.equal(submit.submitter, null);
});
