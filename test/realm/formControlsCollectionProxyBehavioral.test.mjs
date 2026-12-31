import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualDocument,
				VirtualHTMLFormControlsCollection,
				VirtualRadioNodeList,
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
	VirtualDocument,
	VirtualHTMLFormControlsCollection,
	VirtualRadioNodeList,
} = mod;

describe('src/vdom/VirtualDOM.ts VirtualHTMLFormControlsCollection behavioral', () => {
	test('supports static copy, live getter, indexed/named proxy traps, item(), and iteration', () => {
		const doc = new VirtualDocument();
		const a = doc.createElement('input');
		a.setAttribute('name', 'group');
		const b = doc.createElement('input');
		b.setAttribute('name', 'group');
		const c = doc.createElement('button');
		c.setAttribute('id', 'submit-btn');

		// Array source acts as a live view reflecting subsequent updates.
		const backing = [a, b];
		const arrayCol = new VirtualHTMLFormControlsCollection(backing);
		assert.equal(arrayCol.length, 2);
		backing.push(c);
		assert.equal(arrayCol.length, 3);
		assert.equal(arrayCol[2], c);

		// Live getter reflects subsequent updates.
		const liveCol = new VirtualHTMLFormControlsCollection(() => backing);
		assert.equal(liveCol.length, 3);
		assert.equal(0 in liveCol, true);
		assert.equal(3 in liveCol, false);
		assert.equal('submit-btn' in liveCol, true);
		assert.equal('missing' in liveCol, false);

		// item() truncates floats and returns null for negative/non-finite/out-of-bounds.
		assert.equal(liveCol.item(1.9), b);
		assert.equal(liveCol.item(-1), null);
		assert.equal(liveCol.item(NaN), null);
		assert.equal(liveCol.item(Infinity), null);
		assert.equal(liveCol.item(99), null);

		// namedItem() returns null, single element, or VirtualRadioNodeList.
		assert.equal(liveCol.namedItem(''), null);
		assert.equal(liveCol.namedItem('nope'), null);
		assert.equal(liveCol['submit-btn'], c);
		const group = liveCol.namedItem('group');
		assert.equal(group instanceof VirtualRadioNodeList, true);
		assert.equal(group.length, 2);
		assert.deepEqual([...liveCol], [a, b, c]);
	});
});
