import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { build } from 'esbuild';

async function loadMatchAdSdkShim() {
	const result = await build({
		entryPoints: ['src/server/adSdkShims.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	const mod = await import(url);
	return mod.matchAdSdkShim;
}

test('GPT ad SDK shim isolates listeners, slots, and targeting from Object.prototype keys', async () => {
	const matchAdSdkShim = await loadMatchAdSdkShim();
	const bytes = matchAdSdkShim(
		new URL('https://securepubads.g.doubleclick.net/tag/js/gpt.js'),
	);
	assert.ok(bytes);
	const script = new TextDecoder().decode(bytes);
	const sandbox = {
		window: {},
		document: { getElementById: () => null },
		setTimeout: (fn) => fn(),
		Array,
		Object,
		String,
	};
	vm.runInNewContext(script, sandbox);
	const g = sandbox.window.googletag;
	const pubads = g.pubads();

	// Listener registration and removal with inherited keys must not throw.
	let called = 0;
	const fn = () => called++;
	assert.doesNotThrow(() => pubads.addEventListener('constructor', fn));
	assert.doesNotThrow(() => pubads.removeEventListener('toString', fn));
	assert.doesNotThrow(() => pubads.removeEventListener('constructor', fn));

	// Slot targeting with inherited keys must return empty arrays, not functions.
	const slot = g.defineSlot('/test/unit', [300, 250], 'div-1');
	assert.deepEqual(Array.from(slot.getTargeting('constructor')), []);
	assert.deepEqual(Array.from(slot.getTargeting('toString')), []);
	slot.setTargeting('valueOf', 'x');
	assert.deepEqual(Array.from(slot.getTargeting('valueOf')), ['x']);
	slot.clearTargeting();
	assert.deepEqual(Array.from(slot.getTargeting('valueOf')), []);

	// Display with an inherited key must not read Object from slots.
	assert.doesNotThrow(() => g.display('constructor'));
	assert.equal(called, 0);
});
