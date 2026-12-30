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
