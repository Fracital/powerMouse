import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualNodeList,
				VirtualHTMLCollection,
			} from './src/vdom/mdnDomCore.ts';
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

const { VirtualNodeList, VirtualHTMLCollection } = mod;

describe('src/vdom/mdnDomCore.ts VirtualNodeList and VirtualHTMLCollection behavioral', () => {
	test('VirtualNodeList supports live getter, index Proxy traps, item bounds, and iterators', () => {
		const backing = [{ id: 'n0' }, { id: 'n1' }];
		const list = new VirtualNodeList(() => backing);

		assert.equal(list.length, 2);
		assert.equal(list[0], backing[0]);
		assert.equal(list[5], undefined);
		assert.equal(0 in list, true);
		assert.equal(2 in list, false);
		assert.deepEqual(Object.keys(list), ['0', '1']);
		assert.equal(list.item(1), backing[1]);
		assert.equal(list.item(-1), null);
		assert.equal(list.item(NaN), null);
		assert.equal(list.item(2), null);

		backing.push({ id: 'n2' });
		assert.equal(list.length, 3);
		assert.deepEqual(Array.from(list.keys()), [0, 1, 2]);
		assert.deepEqual(
			Array.from(list.entries()).map(([i, n]) => [i, n.id]),
			[
				[0, 'n0'],
				[1, 'n1'],
				[2, 'n2'],
			],
		);

		const seen = [];
		const ctx = { tag: 'x' };
		list.forEach(function (val, idx) {
			seen.push(`${this.tag}:${idx}:${val.id}`);
		}, ctx);
		assert.deepEqual(seen, ['x:0:n0', 'x:1:n1', 'x:2:n2']);
	});

	test('VirtualHTMLCollection supports indexed access, namedItem lookup by id/name, and in trap', () => {
		const a = {
			getAttribute: (k) => (k === 'id' ? 'first' : null),
		};
		const b = {
			getAttribute: (k) => (k === 'name' ? 'second' : null),
		};
		const col = new VirtualHTMLCollection([a, b]);

		assert.equal(col.length, 2);
		assert.equal(col[0], a);
		assert.equal(col.item(1), b);
		assert.equal(col.item(-1), null);
		assert.equal(col.namedItem(''), null);
		assert.equal(col.namedItem('first'), a);
		assert.equal(col.namedItem('second'), b);
		assert.equal(col.first, a);
		assert.equal(col.second, b);
		assert.equal('first' in col, true);
		assert.equal('missing' in col, false);
		assert.deepEqual(Array.from(col), [a, b]);
	});
});
