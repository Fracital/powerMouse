import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualEvent, VirtualCustomEvent } from './src/vdom/VirtualDOM.ts';
				export {
					VirtualMouseEvent,
					VirtualKeyboardEvent,
				} from './src/vdom/mdnEvents.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('mdnEvents classes initialize defaults, custom detail, and modifiers accurately', async () => {
	const {
		VirtualEvent,
		VirtualCustomEvent,
		VirtualMouseEvent,
		VirtualKeyboardEvent,
	} = await loadModules();

	const ev = new VirtualEvent('ping', { bubbles: true, cancelable: true });
	assert.equal(ev.type, 'ping');
	assert.equal(ev.bubbles, true);
	assert.equal(ev.cancelable, true);
	ev.preventDefault();
	assert.equal(ev.defaultPrevented, true);

	const cev = new VirtualCustomEvent('data', { detail: { count: 3 } });
	assert.equal(cev.detail.count, 3);

	const mev = new VirtualMouseEvent('click', {
		clientX: 120,
		clientY: 45,
		ctrlKey: true,
	});
	assert.equal(mev.clientX, 120);
	assert.equal(mev.clientY, 45);
	assert.equal(mev.ctrlKey, true);

	const kev = new VirtualKeyboardEvent('keydown', {
		key: 'Enter',
		code: 'Enter',
		shiftKey: true,
	});
	assert.equal(kev.key, 'Enter');
	assert.equal(kev.code, 'Enter');
	assert.equal(kev.shiftKey, true);
});
