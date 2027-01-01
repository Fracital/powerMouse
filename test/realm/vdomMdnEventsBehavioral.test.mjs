import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

function loadEvents() {
	const res = esbuild.buildSync({
		entryPoints: [path.join(ROOT, 'src/vdom/mdnEvents.ts')],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	const fn = new Function(
		'exports',
		'require',
		'module',
		res.outputFiles[0].text,
	);
	fn(mod.exports, require, mod);
	return mod.exports;
}

const api = loadEvents();

test('mdnEvents handles Mouse, Keyboard, and Pointer event modifiers and coordinates', () => {
	const mouse = new api.VirtualMouseEvent('click', {
		clientX: 12,
		clientY: 34,
		ctrlKey: true,
		modifierShift: false,
		button: 2,
	});
	assert.equal(mouse.clientX, 12);
	assert.equal(mouse.clientY, 34);
	assert.equal(mouse.ctrlKey, true);
	assert.equal(mouse.getModifierState('Control'), true);
	assert.equal(mouse.getModifierState('Shift'), false);
	assert.equal(mouse.button, 2);

	const key = new api.VirtualKeyboardEvent('keydown', {
		key: 'Enter',
		code: 'Enter',
		altKey: true,
		repeat: true,
	});
	assert.equal(key.key, 'Enter');
	assert.equal(key.code, 'Enter');
	assert.equal(key.altKey, true);
	assert.equal(key.repeat, true);

	const ptr = new api.VirtualPointerEvent('pointerdown', {
		pointerId: 7,
		pointerType: 'touch',
		isPrimary: true,
		pressure: 0.5,
	});
	assert.equal(ptr.pointerId, 7);
	assert.equal(ptr.pointerType, 'touch');
	assert.equal(ptr.isPrimary, true);
	assert.equal(ptr.pressure, 0.5);
});

test('mdnEvents handles Message, Close, Progress, HashChange, and PopState events', () => {
	const msg = new api.VirtualMessageEvent('message', {
		data: { ok: true },
		origin: 'https://example.test',
		lastEventId: 'e1',
	});
	assert.deepEqual(msg.data, { ok: true });
	assert.equal(msg.origin, 'https://example.test');
	assert.equal(msg.lastEventId, 'e1');

	const close = new api.VirtualCloseEvent('close', {
		wasClean: true,
		code: 1000,
		reason: 'bye',
	});
	assert.equal(close.wasClean, true);
	assert.equal(close.code, 1000);
	assert.equal(close.reason, 'bye');

	const prog = new api.VirtualProgressEvent('progress', {
		lengthComputable: true,
		loaded: 50,
		total: 100,
	});
	assert.equal(prog.lengthComputable, true);
	assert.equal(prog.loaded, 50);
	assert.equal(prog.total, 100);

	const hash = new api.VirtualHashChangeEvent('hashchange', {
		oldURL: 'https://example.test/#a',
		newURL: 'https://example.test/#b',
	});
	assert.equal(hash.oldURL, 'https://example.test/#a');
	assert.equal(hash.newURL, 'https://example.test/#b');

	const pop = new api.VirtualPopStateEvent('popstate', { state: { p: 2 } });
	assert.deepEqual(pop.state, { p: 2 });
});
