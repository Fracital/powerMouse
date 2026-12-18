import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { VirtualDocument } from '../../dist/vdom.mjs';

describe('google login flicker: layout observer feedback loop', () => {
	it('a host layout sync does not bump the layout mutation version', () => {
		const doc = new VirtualDocument({ url: 'https://accounts.google.com/' });
		const el = doc.createElement('div');
		doc.appendChild(el);
		const before = doc._layoutMutationVersion;
		doc._onHostLayoutSync(el.nodeId, false);
		doc._onHostLayoutSync(el.nodeId, false);
		assert.equal(doc._layoutMutationVersion, before);
	});

	it('a real DOM mutation still bumps the layout mutation version', () => {
		const doc = new VirtualDocument({ url: 'https://accounts.google.com/' });
		const before = doc._layoutMutationVersion;
		doc.appendChild(doc.createElement('span'));
		assert.ok(doc._layoutMutationVersion > before);
	});
});

describe('google login flicker: unchanged sync', () => {
	it('a changed host layout sync still bumps the version', () => {
		const doc = new VirtualDocument({ url: 'https://accounts.google.com/' });
		const before = doc._layoutMutationVersion;
		doc._onHostLayoutSync(0, true);
		assert.equal(doc._layoutMutationVersion, before + 1);
	});
});
