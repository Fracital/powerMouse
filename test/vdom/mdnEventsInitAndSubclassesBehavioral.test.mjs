import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualFocusEvent,
				VirtualInputEvent,
				VirtualKeyboardEvent,
				VirtualMouseEvent,
				VirtualPromiseRejectionEvent,
				VirtualSubmitEvent,
				VirtualUIEvent,
			} from './src/vdom/mdnEvents.ts';
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const {
	VirtualDocument,
	VirtualFocusEvent,
	VirtualInputEvent,
	VirtualKeyboardEvent,
	VirtualMouseEvent,
	VirtualPromiseRejectionEvent,
	VirtualSubmitEvent,
	VirtualUIEvent,
} = mod;

describe('src/vdom/mdnEvents.ts legacy init methods and event subclasses behavioral', () => {
	test('initUIEvent, initMouseEvent, and initKeyboardEvent mutate event fields before dispatch', () => {
		const view = { name: 'win' };
		const ui = new VirtualUIEvent('ui');
		ui.initUIEvent('resize', true, false, view, 3);
		assert.equal(ui.type, 'resize');
		assert.equal(ui.bubbles, true);
		assert.equal(ui.cancelable, false);
		assert.equal(ui.view, view);
		assert.equal(ui.detail, 3);

		const mouse = new VirtualMouseEvent('m');
		mouse.initMouseEvent(
			'click',
			true,
			true,
			view,
			2,
			10,
			20,
			30,
			40,
			true,
			false,
			true,
			false,
			1,
			null,
		);
		assert.equal(mouse.type, 'click');
		assert.equal(mouse.screenX, 10);
		assert.equal(mouse.screenY, 20);
		assert.equal(mouse.clientX, 30);
		assert.equal(mouse.clientY, 40);
		assert.equal(mouse.button, 1);
		assert.equal(mouse.getModifierState('Control'), true);
		assert.equal(mouse.getModifierState('Shift'), true);
		assert.equal(mouse.getModifierState('Alt'), false);

		const kb = new VirtualKeyboardEvent('k');
		kb.initKeyboardEvent('keydown', true, true, view, 'a', 0, true, false);
		assert.equal(kb.type, 'keydown');
		assert.equal(kb.key, 'a');
		assert.equal(kb.getModifierState('Control'), true);
	});

	test('VirtualInputEvent, VirtualFocusEvent, VirtualPromiseRejectionEvent, and VirtualSubmitEvent', () => {
		const ranges = [{ id: 1 }];
		const input = new VirtualInputEvent('input', {
			data: 'x',
			isComposing: true,
			inputType: 'insertText',
			targetRanges: ranges,
		});
		assert.equal(input.data, 'x');
		assert.equal(input.isComposing, true);
		assert.equal(input.inputType, 'insertText');
		const gotRanges = input.getTargetRanges();
		assert.deepEqual(gotRanges, ranges);
		gotRanges.push({ id: 2 });
		assert.equal(input.getTargetRanges().length, 1);

		const doc = new VirtualDocument();
		const btn = doc.createElement('button');
		const focus = new VirtualFocusEvent('focus', { relatedTarget: btn });
		assert.equal(focus.relatedTarget, btn);

		const submit = new VirtualSubmitEvent('submit', { submitter: btn });
		assert.equal(submit.submitter, btn);

		const p = Promise.resolve('ok');
		const rej = new VirtualPromiseRejectionEvent('unhandledrejection', {
			promise: p,
			reason: 'boom',
		});
		assert.equal(rej.promise, p);
		assert.equal(rej.reason, 'boom');
		assert.throws(
			() => new VirtualPromiseRejectionEvent('unhandledrejection', {}),
			TypeError,
		);
	});
});
