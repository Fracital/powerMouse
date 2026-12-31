import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualSubmitEvent,
				VirtualStorageEvent,
				VirtualHashChangeEvent,
				VirtualPopStateEvent,
			} from './src/vdom/mdnEvents.ts';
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
	VirtualSubmitEvent,
	VirtualStorageEvent,
	VirtualHashChangeEvent,
	VirtualPopStateEvent,
} = mod;

describe('src/vdom/mdnEvents.ts submit, storage, hashchange, and popstate behavioral', () => {
	test('VirtualSubmitEvent defaults submitter to null and preserves passed element', () => {
		const def = new VirtualSubmitEvent('submit');
		assert.equal(def.type, 'submit');
		assert.equal(def.submitter, null);

		const fakeBtn = { tagName: 'BUTTON' };
		const ev = new VirtualSubmitEvent('submit', {
			bubbles: true,
			cancelable: true,
			submitter: fakeBtn,
		});
		assert.equal(ev.bubbles, true);
		assert.equal(ev.cancelable, true);
		assert.equal(ev.submitter, fakeBtn);
	});

	test('VirtualStorageEvent initStorageEvent, VirtualHashChangeEvent, and VirtualPopStateEvent work properly', () => {
		const area = { id: 'ls' };
		const sev = new VirtualStorageEvent('storage');
		assert.equal(sev.key, null);
		assert.equal(sev.oldValue, null);
		assert.equal(sev.newValue, null);
		assert.equal(sev.url, '');
		assert.equal(sev.storageArea, null);

		sev.initStorageEvent(
			'storage',
			true,
			false,
			'theme',
			'light',
			'dark',
			'https://example.test/',
			area,
		);
		assert.equal(sev.type, 'storage');
		assert.equal(sev.bubbles, true);
		assert.equal(sev.cancelable, false);
		assert.equal(sev.key, 'theme');
		assert.equal(sev.oldValue, 'light');
		assert.equal(sev.newValue, 'dark');
		assert.equal(sev.url, 'https://example.test/');
		assert.equal(sev.storageArea, area);

		const hash = new VirtualHashChangeEvent('hashchange', {
			oldURL: 'https://example.test/#a',
			newURL: 'https://example.test/#b',
		});
		assert.equal(hash.oldURL, 'https://example.test/#a');
		assert.equal(hash.newURL, 'https://example.test/#b');

		const pop = new VirtualPopStateEvent('popstate', {
			state: { step: 2 },
			hasUAVisualTransition: true,
		});
		assert.deepEqual(pop.state, { step: 2 });
		assert.equal(pop.hasUAVisualTransition, true);

		const popDef = new VirtualPopStateEvent('popstate');
		assert.equal(popDef.state, null);
		assert.equal(popDef.hasUAVisualTransition, false);
	});
});
