import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualDocument,
				VirtualStyleDeclaration,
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

const { VirtualDocument, VirtualToggleEvent } = mod;

describe('src/vdom/VirtualDOM.ts style, dataset, and ToggleEvent behavioral', () => {
	test('VirtualStyleDeclaration parses quoted/paren declarations, priority, custom props, and proxy traps', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');

		el.style.cssText =
			'background-image: url("data:image/svg+xml;utf8,<svg/>"); COLOR: red !important; --CustomKey: 12px;';

		assert.equal(el.style.length, 3);
		assert.equal(
			el.style.getPropertyValue('background-image'),
			'url("data:image/svg+xml;utf8,<svg/>")',
		);
		assert.equal(el.style.getPropertyValue('color'), 'red');
		assert.equal(el.style.getPropertyPriority('color'), 'important');
		assert.equal(el.style.getPropertyValue('--CustomKey'), '12px');
		assert.equal(el.style.getPropertyValue('--customkey'), '');
		assert.equal(el.style.item(1), 'color');
		assert.equal(el.style.item(99), '');

		el.style.backgroundColor = 'blue';
		assert.equal(el.style.getPropertyValue('background-color'), 'blue');
		assert.equal(el.style.backgroundColor, 'blue');
		assert.equal('display' in el.style, true);
		assert.equal(0 in el.style, true);
		assert.equal(
			el.getAttribute('style').includes('background-color: blue;'),
			true,
		);

		assert.equal(el.style.removeProperty('COLOR'), 'red');
		assert.equal(el.style.getPropertyValue('color'), '');
		el.style.backgroundColor = null;
		assert.equal(el.style.getPropertyValue('background-color'), '');

		el.style.setProperty('opacity', '0.5 !important');
		assert.equal(el.style.getPropertyValue('opacity'), '0.5');
		assert.equal(el.style.getPropertyPriority('opacity'), 'important');
		el.style.setProperty('opacity', '   ');
		assert.equal(el.style.getPropertyValue('opacity'), '');
	});

	test('dataset proxy and VirtualToggleEvent behave cleanly', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');

		el.dataset.userId = '42';
		el.dataset.fooBar = 'baz';
		assert.equal(el.getAttribute('data-user-id'), '42');
		assert.equal(el.dataset.userId, '42');
		assert.equal('fooBar' in el.dataset, true);
		assert.equal(
			Object.prototype.hasOwnProperty.call(el.dataset, 'userId'),
			true,
		);
		assert.deepEqual(Object.keys(el.dataset), ['userId', 'fooBar']);

		delete el.dataset.fooBar;
		assert.equal(el.hasAttribute('data-foo-bar'), false);
		assert.equal('fooBar' in el.dataset, false);

		const defaultEv = new VirtualToggleEvent('toggle');
		assert.equal(defaultEv.type, 'toggle');
		assert.equal(defaultEv.oldState, 'closed');
		assert.equal(defaultEv.newState, 'closed');

		const openEv = new VirtualToggleEvent('toggle', {
			oldState: 'closed',
			newState: 'open',
		});
		assert.equal(openEv.oldState, 'closed');
		assert.equal(openEv.newState, 'open');
	});
});
