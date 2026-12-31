import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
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

const { VirtualDocument } = mod;

describe('src/vdom/VirtualDOM.ts VirtualElement value and host sync behavioral', () => {
	test('reflects value for bare select, option, textarea, and input elements', () => {
		const doc = new VirtualDocument();
		const changes = [];
		doc._onValueChange = (id, v) => changes.push([id, v]);

		const sel = doc.createElement('select');
		const o1 = doc.createElement('option');
		o1.textContent = 'First';
		const o2 = doc.createElement('option');
		o2.value = 'two';
		sel.append(o1, o2);

		assert.equal(sel.value, 'First');
		sel.value = 'two';
		assert.equal(sel.selectedIndex, 1);
		assert.equal(sel.value, 'two');
		sel.value = 'missing';
		assert.equal(sel.selectedIndex, -1);
		assert.equal(sel.value, '');

		const ta = doc.createElement('textarea');
		ta.textContent = 'init';
		assert.equal(ta.value, 'init');
		ta.value = 'dirty';
		assert.equal(ta.value, 'dirty');
		assert.deepEqual(changes, [[ta.nodeId, 'dirty']]);

		const input = doc.createElement('input');
		input.setAttribute('value', 'attr');
		assert.equal(input.value, 'attr');
		input.value = 'typed';
		assert.equal(input.value, 'typed');
		assert.deepEqual(changes, [
			[ta.nodeId, 'dirty'],
			[input.nodeId, 'typed'],
		]);
	});

	test('_syncValueFromHost suppresses _onValueChange and bypasses own-property trackers', () => {
		const doc = new VirtualDocument();
		let echoes = 0;
		doc._onValueChange = () => {
			echoes += 1;
		};

		const input = doc.createElement('input');
		let trackerHits = 0;
		Object.defineProperty(input, 'value', {
			configurable: true,
			get() {
				return this._liveValue;
			},
			set() {
				trackerHits += 1;
			},
		});

		input._syncValueFromHost('from-host');
		assert.equal(input._liveValue, 'from-host');
		assert.equal(echoes, 0);
		assert.equal(trackerHits, 0);
	});
});
