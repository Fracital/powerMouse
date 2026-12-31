import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualDocument,
				VirtualEvent,
				registerFocusEventConstructor,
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

const { VirtualDocument, VirtualEvent, registerFocusEventConstructor } = mod;

describe('src/vdom/VirtualDOM.ts entity decoding and focus event constructor behavioral', () => {
	test('decodeEntities handles numeric, surrogate/out-of-range, legacy semicolon-less, and attribute rules', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');
		el.innerHTML =
			'<a href="/?a=1&copy=2&amp;b=3" title="c&copy!">' +
			'&#65;&#x42;&#X1F600;' +
			'&#0;&#xD800;&#x110000;' +
			'&copy &notanentity; & &#xZZ;' +
			'</a>';

		const a = el.firstChild;
		assert.equal(a.getAttribute('href'), '/?a=1&copy=2&b=3');
		assert.equal(a.getAttribute('title'), 'c\u00A9!');
		assert.equal(
			a.textContent,
			'AB\u{1F600}\uFFFD\uFFFD\uFFFD\u00A9 &notanentity; & &#xZZ;',
		);
	});

	test('registerFocusEventConstructor is used for focus/blur/focusin/focusout events', () => {
		const calls = [];
		class CustomFocusEvent extends VirtualEvent {
			constructor(type, init) {
				super(type, init);
				this.relatedTarget = init?.relatedTarget ?? null;
				calls.push({
					type,
					bubbles: this.bubbles,
					cancelable: this.cancelable,
					composed: this.composed,
					relatedTarget: this.relatedTarget,
				});
			}
		}

		registerFocusEventConstructor(CustomFocusEvent);
		const doc = new VirtualDocument();
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		const first = doc.createElement('input');
		const second = doc.createElement('input');
		body.append(first, second);
		html.appendChild(body);
		doc.appendChild(html);

		const seen = [];
		first.addEventListener('blur', (e) => {
			seen.push(e instanceof CustomFocusEvent);
		});

		first.focus();
		second.focus();
		assert.equal(seen[0], true);
		assert.deepEqual(calls, [
			{
				type: 'focus',
				bubbles: false,
				cancelable: false,
				composed: true,
				relatedTarget: null,
			},
			{
				type: 'focusin',
				bubbles: true,
				cancelable: false,
				composed: true,
				relatedTarget: null,
			},
			{
				type: 'blur',
				bubbles: false,
				cancelable: false,
				composed: true,
				relatedTarget: second,
			},
			{
				type: 'focusout',
				bubbles: true,
				cancelable: false,
				composed: true,
				relatedTarget: second,
			},
			{
				type: 'focus',
				bubbles: false,
				cancelable: false,
				composed: true,
				relatedTarget: first,
			},
			{
				type: 'focusin',
				bubbles: true,
				cancelable: false,
				composed: true,
				relatedTarget: first,
			},
		]);
	});
});
