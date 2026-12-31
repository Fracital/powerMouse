import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualCustomEvent,
				VirtualDocument,
				VirtualSVGAnimatedString,
				VirtualToggleEvent,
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

const {
	VirtualCustomEvent,
	VirtualDocument,
	VirtualSVGAnimatedString,
	VirtualToggleEvent,
} = mod;

describe('src/vdom/VirtualDOM.ts VirtualSVGAnimatedString, VirtualCustomEvent, and VirtualToggleEvent behavioral', () => {
	test('VirtualSVGAnimatedString reflects class attribute with SVGAnimatedString tag', () => {
		const doc = new VirtualDocument();
		const el = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
		const anim = new VirtualSVGAnimatedString(el);

		assert.equal(
			Object.prototype.toString.call(anim),
			'[object SVGAnimatedString]',
		);
		assert.equal(anim.baseVal, '');
		assert.equal(anim.animVal, '');
		assert.equal(anim.toString(), '');

		anim.baseVal = 'icon active';
		assert.equal(el.getAttribute('class'), 'icon active');
		assert.equal(anim.animVal, 'icon active');
		assert.equal(anim.toString(), 'icon active');

		anim.baseVal = null;
		assert.equal(el.getAttribute('class'), '');
		anim.baseVal = undefined;
		assert.equal(el.getAttribute('class'), '');
	});

	test('VirtualCustomEvent and VirtualToggleEvent apply defaults and preserve falsy values', () => {
		const defaultCustom = new VirtualCustomEvent('ping');
		assert.equal(defaultCustom.detail, null);
		assert.equal(defaultCustom.bubbles, false);
		assert.equal(defaultCustom.cancelable, false);

		assert.equal(new VirtualCustomEvent('z', { detail: 0 }).detail, 0);
		assert.equal(new VirtualCustomEvent('e', { detail: '' }).detail, '');
		assert.equal(new VirtualCustomEvent('f', { detail: false }).detail, false);
		const obj = { ok: true };
		const fullCustom = new VirtualCustomEvent('full', {
			detail: obj,
			bubbles: true,
			cancelable: true,
			composed: true,
		});
		assert.equal(fullCustom.detail, obj);
		assert.equal(fullCustom.bubbles, true);
		assert.equal(fullCustom.cancelable, true);
		assert.equal(fullCustom.composed, true);

		const defaultToggle = new VirtualToggleEvent('toggle');
		assert.equal(defaultToggle.oldState, 'closed');
		assert.equal(defaultToggle.newState, 'closed');

		const customToggle = new VirtualToggleEvent('beforetoggle', {
			oldState: 'closed',
			newState: 'open',
			cancelable: true,
		});
		assert.equal(customToggle.oldState, 'closed');
		assert.equal(customToggle.newState, 'open');
		assert.equal(customToggle.cancelable, true);
	});
});
