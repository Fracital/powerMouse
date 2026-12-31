import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualEvent,
				markVirtualEventTrusted,
				isKnownCssStyleProperty,
			} from './src/vdom/VirtualDOM.ts';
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

const { VirtualEvent, markVirtualEventTrusted, isKnownCssStyleProperty } = mod;

describe('src/vdom/VirtualDOM.ts isKnownCssStyleProperty and VirtualEvent behavioral', () => {
	test('isKnownCssStyleProperty handles standard, float, webkit, vendor-rejected, and custom props', () => {
		assert.equal(isKnownCssStyleProperty(''), false);
		assert.equal(isKnownCssStyleProperty('--custom'), false);
		assert.equal(isKnownCssStyleProperty('cssFloat'), true);
		assert.equal(isKnownCssStyleProperty('float'), true);
		assert.equal(isKnownCssStyleProperty('backgroundColor'), true);
		assert.equal(isKnownCssStyleProperty('webkitLineClamp'), true);
		assert.equal(isKnownCssStyleProperty('-webkit-transform'), true);
		assert.equal(isKnownCssStyleProperty('MozTransform'), false);
		assert.equal(isKnownCssStyleProperty('msFilter'), false);
		assert.equal(isKnownCssStyleProperty('OTransform'), false);
		assert.equal(isKnownCssStyleProperty('-moz-appearance'), false);
		assert.equal(isKnownCssStyleProperty('notARealCssProp'), false);
	});

	test('VirtualEvent manages isTrusted, cancelBubble, preventDefault, and initEvent guards', () => {
		const ev = new VirtualEvent('click', { bubbles: true, cancelable: false });
		assert.equal(ev.isTrusted, false);
		assert.equal(markVirtualEventTrusted(ev), ev);
		assert.equal(ev.isTrusted, true);

		ev.preventDefault();
		assert.equal(ev.defaultPrevented, false);

		ev.stopPropagation();
		assert.equal(ev.cancelBubble, true);
		ev.cancelBubble = false;
		assert.equal(ev.cancelBubble, true);

		ev.initEvent('custom', false, true);
		assert.equal(ev.type, 'custom');
		assert.equal(ev.bubbles, false);
		assert.equal(ev.cancelable, true);
		assert.equal(ev.cancelBubble, false);
		assert.equal(ev.isTrusted, false);

		ev.preventDefault();
		assert.equal(ev.defaultPrevented, true);

		// initEvent is ignored while an event is being dispatched.
		ev._eventPhase = 2;
		ev.initEvent('ignored', true, false);
		assert.equal(ev.type, 'custom');
		assert.deepEqual(ev.composedPath(), []);
	});
});
