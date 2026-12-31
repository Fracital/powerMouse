import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export {
				VirtualValidityState,
				VirtualAttributeTokenList,
				createHtmlElementForTag,
			} from './src/vdom/mdnHtmlElements.ts';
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
	VirtualValidityState,
	VirtualAttributeTokenList,
	createHtmlElementForTag,
} = mod;

describe('src/vdom/mdnHtmlElements.ts VirtualValidityState and VirtualAttributeTokenList behavioral', () => {
	test('VirtualValidityState evaluates all flags and derives valid dynamically', () => {
		const flags = {
			badInput: false,
			customError: false,
			patternMismatch: false,
			rangeOverflow: false,
			rangeUnderflow: false,
			stepMismatch: false,
			tooLong: false,
			tooShort: false,
			typeMismatch: false,
			valueMissing: false,
		};
		const state = new VirtualValidityState(() => flags);
		assert.equal(state.valid, true);

		for (const key of Object.keys(flags)) {
			flags[key] = true;
			assert.equal(state[key], true);
			assert.equal(state.valid, false);
			flags[key] = false;
			assert.equal(state[key], false);
			assert.equal(state.valid, true);
		}
	});

	test('VirtualAttributeTokenList handles add, remove, toggle, replace, item, and supports', () => {
		const doc = new VirtualDocument();
		const el = createHtmlElementForTag(doc, 'div');
		const list = new VirtualAttributeTokenList(
			el,
			'rel',
			new Set(['noopener', 'noreferrer']),
		);

		assert.equal(list.length, 0);
		assert.equal(list.item(0), null);
		list.add('noopener', 'noopener', 'nofollow');
		assert.equal(list.length, 2);
		assert.equal(list.contains('noopener'), true);
		assert.equal(list.item(1), 'nofollow');

		assert.equal(list.toggle('nofollow'), false);
		assert.equal(list.toggle('nofollow', true), true);
		assert.equal(list.replace('nofollow', 'noreferrer'), true);
		assert.equal(list.replace('missing', 'x'), false);

		assert.equal(list.supports('NOOPENER'), true);
		assert.equal(list.supports('bogus'), false);

		list.remove('noopener');
		assert.equal(el.getAttribute('rel'), 'noreferrer');
		assert.deepEqual(Array.from(list), ['noreferrer']);
	});
});
