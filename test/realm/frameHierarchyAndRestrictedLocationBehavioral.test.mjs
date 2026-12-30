import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { createVirtualWindowHierarchy } from './src/vdom/FrameBridge.ts';
				export { createRestrictedLocationProxy } from './src/vdom/WindowProxy.ts';
			`,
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

describe('createVirtualWindowHierarchy and createRestrictedLocationProxy behavioral', () => {
	test('createVirtualWindowHierarchy builds, mutates, guards duplicates/missing parents, and disposes recursively', async () => {
		const { createVirtualWindowHierarchy } = await loadModules();
		const tree = createVirtualWindowHierarchy({
			frameId: 'top',
			origin: 'https://top.example',
			children: [{ frameId: 'c1', origin: 'https://c1.example' }],
		});

		assert.equal(tree.getFrame('top'), tree.top);
		assert.equal(tree.getFrame('missing'), null);
		assert.throws(
			() =>
				tree.addChild('top', { frameId: 'c1', origin: 'https://dup.example' }),
			/already exists/,
		);
		assert.throws(
			() =>
				tree.addChild('nope', { frameId: 'c2', origin: 'https://c2.example' }),
			/does not exist/,
		);

		const grandchild = tree.addChild('c1', {
			frameId: 'gc1',
			origin: 'https://gc1.example',
		});
		assert.equal(grandchild.top, tree.top);
		assert.equal(tree.removeFrame('c1'), true);
		assert.equal(tree.removeFrame('c1'), false);
		assert.equal(tree.getFrame('gc1'), null);
		assert.equal(grandchild.closed, true);

		tree.dispose();
		assert.equal(tree.top.closed, true);
		assert.equal(tree.framesById.size, 0);
	});

	test('createRestrictedLocationProxy allows href write and replace, and throws SecurityError on forbidden ops', async () => {
		const { createRestrictedLocationProxy } = await loadModules();
		const navs = [];
		const loc = createRestrictedLocationProxy(
			() => 'https://caller.example',
			() => 'https://target.example',
			(url) => navs.push(url),
		);

		assert.equal(loc.then, undefined);
		assert.equal('href' in loc, true);
		assert.equal('replace' in loc, true);
		assert.equal('then' in loc, false);
		assert.equal(Object.getPrototypeOf(loc), null);

		loc.href = 'https://target.example/a';
		loc.replace('https://target.example/b');
		assert.deepEqual(navs, [
			'https://target.example/a',
			'https://target.example/b',
		]);

		const desc = Object.getOwnPropertyDescriptor(loc, 'href');
		assert.equal(typeof desc.set, 'function');
		assert.equal(desc.get, undefined);

		const isSec = (err) => err.name === 'SecurityError';
		assert.throws(() => loc.href, isSec);
		assert.throws(() => loc.pathname, isSec);
		assert.throws(() => {
			loc.pathname = '/x';
		}, isSec);
		assert.throws(() => Object.keys(loc), isSec);
		assert.throws(() => delete loc.href, isSec);
		assert.throws(() => Object.setPrototypeOf(loc, {}), isSec);
		assert.throws(() => Object.preventExtensions(loc), isSec);
	});
});
