import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/VirtualDOM.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('VirtualEvent.initEvent resets flags and metadata', async () => {
	const { VirtualEvent } = await loadVdom();

	const ev = new VirtualEvent('old', { bubbles: false, cancelable: true });
	assert.equal(ev.isTrusted, false);
	ev.preventDefault();
	ev.stopPropagation();
	assert.equal(ev.defaultPrevented, true);
	assert.equal(ev.cancelBubble, true);

	ev.initEvent('new', true, false);
	assert.equal(ev.type, 'new');
	assert.equal(ev.bubbles, true);
	assert.equal(ev.cancelable, false);
	assert.equal(ev.defaultPrevented, false);
	assert.equal(ev.cancelBubble, false);
	assert.equal(ev.isTrusted, false);
});

test('VirtualCustomEvent defaults detail to null and preserves falsy values', async () => {
	const { VirtualCustomEvent } = await loadVdom();

	const empty = new VirtualCustomEvent('a');
	assert.equal(empty.type, 'a');
	assert.equal(empty.detail, null);
	assert.equal(empty.isTrusted, false);

	const nullInit = new VirtualCustomEvent('b', null);
	assert.equal(nullInit.detail, null);

	const zero = new VirtualCustomEvent('c', {
		detail: 0,
		bubbles: true,
		cancelable: true,
	});
	assert.equal(zero.detail, 0);
	assert.equal(zero.bubbles, true);
	assert.equal(zero.cancelable, true);

	const boolFalse = new VirtualCustomEvent('d', { detail: false });
	assert.equal(boolFalse.detail, false);

	const obj = { ok: true };
	const withObj = new VirtualCustomEvent('e', { detail: obj });
	assert.equal(withObj.detail, obj);
});
