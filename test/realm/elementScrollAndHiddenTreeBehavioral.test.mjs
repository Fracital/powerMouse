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

describe('src/vdom/VirtualDOM.ts VirtualElement scroll state and hidden-in-tree behavioral', () => {
	test('_setScrollLocal and _syncHostScroll clamp non-finite/negative values and track dirty flags', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');

		el._setScrollLocal(12.5, 45);
		assert.equal(el._isScrollLeftDirty, true);
		assert.equal(el._isScrollTopDirty, true);
		assert.equal(el.scrollLeft, 12.5);
		assert.equal(el.scrollTop, 45);

		el._setScrollLocal(-10, Number.NaN);
		assert.equal(el.scrollLeft, 0);
		assert.equal(el.scrollTop, 0);

		el._syncHostScroll(Number.POSITIVE_INFINITY, 30);
		assert.equal(el._isScrollLeftDirty, false);
		assert.equal(el._isScrollTopDirty, false);
		assert.equal(el.scrollLeft, 0);
		assert.equal(el.scrollTop, 30);
	});

	test('_isHiddenInTree and pendingDisplayShow propagate through ancestors and clear on sync', () => {
		const doc = new VirtualDocument();
		const outer = doc.createElement('div');
		const inner = doc.createElement('span');
		outer.appendChild(inner);

		assert.equal(inner._isHiddenInTree(), false);
		assert.equal(inner._hasPendingDisplayShowInTree(), false);

		outer.setAttribute('hidden', '');
		assert.equal(inner._isHiddenInTree(), true);
		outer.removeAttribute('hidden');
		assert.equal(inner._isHiddenInTree(), false);

		outer.style.setProperty('display', 'none');
		assert.equal(inner._isHiddenInTree(), true);

		outer.style.setProperty('display', 'block');
		assert.equal(inner._isHiddenInTree(), false);
		assert.equal(inner._hasPendingDisplayShowInTree(), true);

		outer._clearPendingSameTickGeometry();
		assert.equal(inner._hasPendingDisplayShowInTree(), false);
	});
});
