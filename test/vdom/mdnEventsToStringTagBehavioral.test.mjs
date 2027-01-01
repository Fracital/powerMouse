import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadEvents() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualUIEvent,
					VirtualMouseEvent,
					VirtualKeyboardEvent,
					VirtualInputEvent,
					VirtualFocusEvent,
					VirtualPointerEvent,
					VirtualWheelEvent,
					VirtualMessageEvent,
					VirtualErrorEvent,
					VirtualPromiseRejectionEvent,
					VirtualCloseEvent,
					VirtualProgressEvent,
					VirtualStorageEvent,
					VirtualHashChangeEvent,
					VirtualPopStateEvent,
					VirtualSubmitEvent,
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

const ev = await loadEvents();

describe('mdnEvents Symbol.toStringTag', () => {
	test('all 16 Virtual*Event classes expose exact WebIDL interface names', () => {
		const cases = [
			[new ev.VirtualUIEvent('ui'), 'UIEvent'],
			[new ev.VirtualMouseEvent('click'), 'MouseEvent'],
			[new ev.VirtualKeyboardEvent('keydown'), 'KeyboardEvent'],
			[new ev.VirtualInputEvent('input'), 'InputEvent'],
			[new ev.VirtualFocusEvent('focus'), 'FocusEvent'],
			[new ev.VirtualPointerEvent('pointerdown'), 'PointerEvent'],
			[new ev.VirtualWheelEvent('wheel'), 'WheelEvent'],
			[new ev.VirtualMessageEvent('message'), 'MessageEvent'],
			[new ev.VirtualErrorEvent('error'), 'ErrorEvent'],
			[
				new ev.VirtualPromiseRejectionEvent('unhandledrejection', {
					promise: Promise.resolve(),
				}),
				'PromiseRejectionEvent',
			],
			[new ev.VirtualCloseEvent('close'), 'CloseEvent'],
			[new ev.VirtualProgressEvent('progress'), 'ProgressEvent'],
			[new ev.VirtualStorageEvent('storage'), 'StorageEvent'],
			[new ev.VirtualHashChangeEvent('hashchange'), 'HashChangeEvent'],
			[new ev.VirtualPopStateEvent('popstate'), 'PopStateEvent'],
			[new ev.VirtualSubmitEvent('submit'), 'SubmitEvent'],
		];

		for (const [instance, tag] of cases) {
			assert.equal(Object.prototype.toString.call(instance), `[object ${tag}]`);
			assert.equal(instance[Symbol.toStringTag], tag);
		}
	});
});
