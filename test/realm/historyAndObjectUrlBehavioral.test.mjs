import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				VirtualBlob,
				VirtualHistory,
				VirtualObjectURLRegistry,
				VirtualURL,
			} from './src/realm/mdnWebPlatform.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/realm/mdnWebPlatform.ts VirtualHistory and VirtualObjectURLRegistry behavioral', () => {
	test('VirtualHistory clones state, enforces same-origin URLs, truncates forward stack, and fires callbacks', async () => {
		const { VirtualHistory } = await loadWebPlatform();
		const navs = [];
		const pops = [];
		const history = new VirtualHistory({
			url: 'https://example.com/start',
			onNavigate: (url, state) => navs.push({ url, state }),
			onPopState: (state, url) => pops.push({ state, url }),
		});

		assert.equal(history.length, 1);
		assert.equal(history.scrollRestoration, 'auto');
		history.scrollRestoration = 'manual';
		history.scrollRestoration = 'bogus';
		assert.equal(history.scrollRestoration, 'manual');

		const s1 = { step: 1 };
		history.pushState(s1, '', '/one?a=1');
		s1.step = 999;
		assert.deepEqual(history.state, { step: 1 });
		assert.equal(history.currentUrl, 'https://example.com/one?a=1');

		history.pushState({ step: 2 }, '', '/two');
		assert.equal(history.length, 3);

		history.back();
		assert.deepEqual(history.state, { step: 1 });
		assert.equal(history.currentUrl, 'https://example.com/one?a=1');

		// Pushing while behind head drops the forward entry.
		history.pushState({ step: 3 }, '', '/branch');
		assert.equal(history.length, 3);
		assert.equal(history.currentUrl, 'https://example.com/branch');

		history.replaceState({ step: 3, replaced: true }, '', '');
		assert.deepEqual(history.state, { step: 3, replaced: true });
		assert.equal(history.currentUrl, 'https://example.com/branch');

		// Out-of-bounds go() is a no-op; go(0) reloads current entry without popstate.
		const popCountBefore = pops.length;
		history.go(99);
		history.go(-99);
		history.go(0);
		assert.equal(pops.length, popCountBefore);

		history.go(-2);
		assert.equal(history.currentUrl, 'https://example.com/start');
		history.forward();
		assert.equal(history.currentUrl, 'https://example.com/one?a=1');
		assert.equal(navs.length >= 6, true);

		assert.throws(
			() => history.pushState({}, '', 'https://evil.example/hijack'),
			(err) => err.name === 'SecurityError',
		);
	});

	test('VirtualObjectURLRegistry creates, resolves, revokes, and clears blob URLs', async () => {
		const { VirtualBlob, VirtualObjectURLRegistry } = await loadWebPlatform();
		const registry = new VirtualObjectURLRegistry('https://app.example');

		assert.throws(
			() => registry.createObjectURL({ notABlob: true }),
			/must be a VirtualBlob/,
		);
		assert.equal(registry.size, 0);

		const blob1 = new VirtualBlob(['hello'], { type: 'text/plain' });
		const blob2 = new VirtualBlob(['world'], { type: 'text/plain' });
		const u1 = registry.createObjectURL(blob1);
		const u2 = registry.createObjectURL(blob2);

		assert.equal(u1.startsWith('blob:https://app.example/'), true);
		assert.notEqual(u1, u2);
		assert.equal(registry.size, 2);
		assert.equal(registry.resolve(u1), blob1);
		assert.equal(registry.resolve('blob:missing'), null);

		registry.revokeObjectURL(u1);
		assert.equal(registry.size, 1);
		assert.equal(registry.resolve(u1), null);

		registry.clear();
		assert.equal(registry.size, 0);
		assert.equal(registry.resolve(u2), null);
	});
});
