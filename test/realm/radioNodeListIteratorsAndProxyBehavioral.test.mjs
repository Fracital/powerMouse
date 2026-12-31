import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualRadioNodeList,
				VirtualHTMLFormControlsCollection,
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

const { VirtualRadioNodeList, VirtualHTMLFormControlsCollection } = mod;

describe('src/vdom/VirtualDOM.ts RadioNodeList and FormControlsCollection behavioral', () => {
	test('VirtualRadioNodeList supports Proxy index traps, item bounds, forEach thisArg, and iterators', () => {
		const backing = [
			{ localName: 'input', getAttribute: () => null },
			{ localName: 'input', getAttribute: () => null },
		];
		const list = new VirtualRadioNodeList(() => backing);

		assert.equal(list.length, 2);
		assert.equal(list[0], backing[0]);
		assert.equal(list[5], undefined);
		assert.equal(0 in list, true);
		assert.equal(2 in list, false);
		assert.equal(list.item(1), backing[1]);
		assert.equal(list.item(-1), null);
		assert.equal(list.item(NaN), null);
		assert.equal(list.item(2), null);

		assert.deepEqual(Array.from(list.keys()), [0, 1]);
		assert.deepEqual(Array.from(list.values()), backing);
		assert.deepEqual(Array.from(list.entries()), [
			[0, backing[0]],
			[1, backing[1]],
		]);
		assert.deepEqual(Array.from(list), backing);

		const seen = [];
		const ctx = { p: 'r' };
		list.forEach(function (el, i) {
			seen.push(`${this.p}:${i}:${el === backing[i]}`);
		}, ctx);
		assert.deepEqual(seen, ['r:0:true', 'r:1:true']);
	});

	test('VirtualHTMLFormControlsCollection supports live arrays and Proxy named/index traps', () => {
		const el = {
			localName: 'input',
			getAttribute: (k) => (k === 'id' ? 'u' : null),
		};
		const src = [el];
		const col = new VirtualHTMLFormControlsCollection(src);
		assert.equal(col.length, 1);
		assert.equal(col[0], el);
		assert.equal(col.u, el);
		assert.equal('u' in col, true);
		assert.equal('missing' in col, false);
		assert.equal(col.item(0), el);
		assert.equal(col.item(-1), null);
		assert.equal(col.namedItem(''), null);
		assert.deepEqual(Array.from(col), [el]);

		src.push({ localName: 'input', getAttribute: () => null });
		assert.equal(col.length, 2);
	});
});
