import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadEvents() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/mdnEvents.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualUIEvent, VirtualMouseEvent, and VirtualKeyboardEvent read init getters once', async () => {
	const mod = await loadEvents();
	const counts = Object.create(null);
	const track = (key, value) => ({
		enumerable: true,
		get() {
			counts[key] = (counts[key] ?? 0) + 1;
			return value;
		},
	});

	const ui = new mod.VirtualUIEvent(
		'resize',
		Object.defineProperties(
			{},
			{
				detail: track('uiDetail', 2),
				which: track('uiWhich', 1),
			},
		),
	);
	assert.equal(ui.detail, 2);
	assert.equal(ui.which, 1);

	const mouse = new mod.VirtualMouseEvent(
		'click',
		Object.defineProperties(
			{},
			{
				screenX: track('screenX', 10),
				clientX: track('clientX', 20),
				pageX: track('pageX', 30),
				offsetX: track('offsetX', 40),
				layerX: track('layerX', 50),
				movementX: track('movementX', 5),
				button: track('button', 1),
				buttons: track('buttons', 3),
			},
		),
	);
	assert.equal(mouse.clientX, 20);
	assert.equal(mouse.button, 1);
	assert.equal(mouse.buttons, 3);

	const key = new mod.VirtualKeyboardEvent(
		'keydown',
		Object.defineProperties(
			{},
			{
				key: track('key', 'a'),
				code: track('code', 'KeyA'),
				location: track('location', 1),
				charCode: track('charCode', 97),
				keyCode: track('keyCode', 65),
				keyIdentifier: track('keyIdentifier', 'U+0041'),
			},
		),
	);
	assert.equal(key.key, 'a');
	assert.equal(key.keyCode, 65);

	for (const [name, count] of Object.entries(counts)) {
		assert.equal(count, 1, `expected single read for ${name}`);
	}
});

test('remaining mdnEvents constructors read init getters once', async () => {
	const mod = await loadEvents();
	const counts = Object.create(null);
	const track = (key, value) => ({
		enumerable: true,
		get() {
			counts[key] = (counts[key] ?? 0) + 1;
			return value;
		},
	});

	const input = new mod.VirtualInputEvent(
		'input',
		Object.defineProperties(
			{},
			{
				data: track('inputData', 'x'),
				inputType: track('inputType', 'insertText'),
				targetRanges: track('targetRanges', []),
			},
		),
	);
	assert.equal(input.data, 'x');
	assert.equal(input.inputType, 'insertText');

	const pointer = new mod.VirtualPointerEvent(
		'pointermove',
		Object.defineProperties(
			{},
			{
				pointerId: track('pointerId', 1),
				width: track('width', 2),
				pressure: track('pressure', 0.5),
				pointerType: track('pointerType', 'pen'),
				coalescedEvents: track('coalescedEvents', []),
				predictedEvents: track('predictedEvents', []),
			},
		),
	);
	assert.equal(pointer.pointerId, 1);
	assert.equal(pointer.pressure, 0.5);

	const wheel = new mod.VirtualWheelEvent(
		'wheel',
		Object.defineProperties(
			{},
			{
				deltaX: track('deltaX', 1),
				deltaY: track('deltaY', 2),
				deltaZ: track('deltaZ', 3),
				deltaMode: track('deltaMode', 0),
			},
		),
	);
	assert.equal(wheel.deltaY, 2);

	const msg = new mod.VirtualMessageEvent(
		'message',
		Object.defineProperties(
			{},
			{
				data: track('msgData', 'hi'),
				origin: track('msgOrigin', 'https://example.com'),
				lastEventId: track('lastEventId', '1'),
				ports: track('ports', []),
			},
		),
	);
	assert.equal(msg.data, 'hi');

	const err = new mod.VirtualErrorEvent(
		'error',
		Object.defineProperties(
			{},
			{
				message: track('errMsg', 'boom'),
				filename: track('errFile', 'a.js'),
				lineno: track('lineno', 3),
				colno: track('colno', 4),
				error: track('errorObj', null),
			},
		),
	);
	assert.equal(err.message, 'boom');

	const close = new mod.VirtualCloseEvent(
		'close',
		Object.defineProperties(
			{},
			{ code: track('closeCode', 1000), reason: track('closeReason', 'bye') },
		),
	);
	assert.equal(close.code, 1000);

	const prog = new mod.VirtualProgressEvent(
		'progress',
		Object.defineProperties(
			{},
			{ loaded: track('loaded', 5), total: track('total', 10) },
		),
	);
	assert.equal(prog.loaded, 5);

	const store = new mod.VirtualStorageEvent(
		'storage',
		Object.defineProperties(
			{},
			{
				key: track('storeKey', 'k'),
				oldValue: track('oldValue', 'a'),
				newValue: track('newValue', 'b'),
				url: track('storeUrl', 'https://example.com/'),
			},
		),
	);
	assert.equal(store.key, 'k');

	const hash = new mod.VirtualHashChangeEvent(
		'hashchange',
		Object.defineProperties(
			{},
			{
				oldURL: track('oldURL', 'https://example.com/#1'),
				newURL: track('newURL', 'https://example.com/#2'),
			},
		),
	);
	assert.equal(hash.newURL, 'https://example.com/#2');

	const pop = new mod.VirtualPopStateEvent(
		'popstate',
		Object.defineProperties({}, { state: track('popState', { a: 1 }) }),
	);
	assert.deepEqual(pop.state, { a: 1 });

	for (const [name, count] of Object.entries(counts)) {
		assert.equal(count, 1, `expected single read for ${name}`);
	}
});

test('VirtualPromiseRejectionEvent and Mouse/Keyboard modifier keys read init getters once', async () => {
	const mod = await loadEvents();
	const counts = Object.create(null);
	const track = (key, value) => ({
		enumerable: true,
		get() {
			counts[key] = (counts[key] ?? 0) + 1;
			return value;
		},
	});

	const p = Promise.resolve();
	const rej = new mod.VirtualPromiseRejectionEvent(
		'unhandledrejection',
		Object.defineProperties(
			{},
			{ promise: track('promise', p), reason: track('reason', 'err') },
		),
	);
	assert.equal(rej.promise, p);
	assert.equal(rej.reason, 'err');

	const mouse = new mod.VirtualMouseEvent(
		'click',
		Object.defineProperties(
			{},
			{
				ctrlKey: track('mouseCtrl', true),
				shiftKey: track('mouseShift', true),
				altKey: track('mouseAlt', false),
				metaKey: track('mouseMeta', false),
			},
		),
	);
	assert.equal(mouse.getModifierState('Control'), true);
	assert.equal(mouse.getModifierState('Shift'), true);

	const key = new mod.VirtualKeyboardEvent(
		'keydown',
		Object.defineProperties(
			{},
			{
				ctrlKey: track('keyCtrl', false),
				shiftKey: track('keyShift', true),
				altKey: track('keyAlt', true),
				metaKey: track('keyMeta', false),
			},
		),
	);
	assert.equal(key.getModifierState('Alt'), true);

	for (const [name, count] of Object.entries(counts)) {
		assert.equal(count, 1, `expected single read for ${name}`);
	}
});
