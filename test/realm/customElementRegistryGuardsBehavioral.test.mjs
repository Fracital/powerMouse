import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadBundle() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w398-beh-'));
	const out = path.join(dir, 'bundle.mjs');
	await build({
		stdin: {
			contents: `
				export { VirtualCustomElementRegistry } from './src/realm/mdnWave3Platform.ts';
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualCustomElementRegistry validates names, constructors, duplicates, and extends', async () => {
	const { mod, cleanup } = await loadBundle();
	try {
		const reg = new mod.VirtualCustomElementRegistry();

		for (const bad of ['div', 'My-El', 'font-face', '-bad']) {
			assert.throws(
				() => reg.define(bad, class {}),
				(err) => {
					return err.name === 'SyntaxError';
				},
			);
		}
		assert.throws(() => reg.define('good-el', null), TypeError);
		assert.throws(() => reg.upgrade({}), TypeError);

		class GoodEl {}
		reg.define('good-el', GoodEl);
		assert.equal(reg.get('good-el'), GoodEl);
		assert.equal(reg.getName(GoodEl), 'good-el');
		assert.equal(reg.get('missing-el'), undefined);
		assert.equal(reg.getName(class {}), null);

		assert.throws(
			() => reg.define('good-el', class {}),
			(err) => err.name === 'NotSupportedError',
		);
		assert.throws(
			() => reg.define('other-el', GoodEl),
			(err) => err.name === 'NotSupportedError',
		);
		assert.throws(
			() => reg.define('ext-el', class {}, { extends: 'good-el' }),
			(err) => err.name === 'NotSupportedError',
		);

		await assert.rejects(
			() => reg.whenDefined('badname'),
			(err) => err.name === 'SyntaxError',
		);
		assert.equal(await reg.whenDefined('good-el'), GoodEl);

		const p1 = reg.whenDefined('later-el');
		const p2 = reg.whenDefined('later-el');
		assert.equal(p1, p2);
		class LaterEl {}
		reg.define('later-el', LaterEl);
		assert.equal(await p1, LaterEl);
	} finally {
		await cleanup();
	}
});

test('VirtualCustomElementRegistry upgrades matching elements once with lifecycle callbacks', async () => {
	const { mod, cleanup } = await loadBundle();
	try {
		const doc = new mod.VirtualDocument();
		const host = doc.createElement('div');
		const el = doc.createElement('my-widget');
		el.setAttribute('data-state', 'ready');
		el.setAttribute('data-ignored', 'nope');
		host.appendChild(el);
		doc.appendChild(host);

		const reg = new mod.VirtualCustomElementRegistry(doc);
		const calls = [];

		class MyWidget {
			static observedAttributes = ['data-state'];
			attributeChangedCallback(name, oldVal, newVal) {
				calls.push(['attr', name, oldVal, newVal]);
			}
			connectedCallback() {
				calls.push(['connected']);
			}
		}

		reg.define('my-widget', MyWidget);
		assert.deepEqual(calls, [
			['attr', 'data-state', null, 'ready'],
			['connected'],
		]);

		// Calling upgrade again must not re-fire callbacks for the same element.
		reg.upgrade(doc);
		assert.equal(calls.length, 2);
	} finally {
		await cleanup();
	}
});
