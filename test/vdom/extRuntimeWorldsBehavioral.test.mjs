import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadWorlds(worldSourceCode = '') {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { makeWorld, pageSide } from './src/extensions/runtime/worlds.ts';
				export { useNatives } from './src/extensions/runtime/natives.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		plugins: [
			{
				name: 'stub-world-source',
				setup(build) {
					build.onResolve({ filter: /^extensions-world:source$/ }, () => ({
						path: 'extensions-world:source',
						namespace: 'virtual',
					}));
					build.onLoad({ filter: /.*/, namespace: 'virtual' }, () => ({
						contents: `export default ${JSON.stringify(worldSourceCode)};`,
						loader: 'js',
					}));
				},
			},
		],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('pageSide exposes reflect, protos, access lookup, and snapshot originals', async () => {
	const { pageSide, useNatives } = await loadWorlds();
	useNatives({
		Reflect,
		getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
		defineProperty: Object.defineProperty,
		Error,
	});

	class CustomCtor {
		hello() {
			return 'world';
		}
	}
	const fakeGlobal = {
		Object,
		Function,
		Promise,
		Reflect,
		Number: { prototype: {} },
		Error,
		CustomCtor,
	};
	const accessKey = '__test_access__';
	const fakeAccess = { get2: () => 1, set2: () => true };
	const side = pageSide(
		fakeGlobal,
		{ localName: (el) => el?.tag ?? '' },
		() => accessKey,
	);

	assert.equal(side.access(), undefined);
	fakeGlobal.Number.prototype[accessKey] = fakeAccess;
	assert.equal(side.access(), fakeAccess);

	assert.equal(side.original(fakeGlobal), undefined);
	side.snapshot();
	assert.ok(side.original(fakeGlobal));
	assert.ok(side.original(CustomCtor));
	assert.ok(side.original(CustomCtor.prototype));
	assert.equal(side.localName({ tag: 'div' }), 'div');
	assert.equal(side.reflect.get({ a: 7 }, 'a'), 7);
});

test('makeWorld mounts a closed shadow iframe, invokes factory, cleans up DOM, and swallows EvalError', async () => {
	const factoryCode = `
		globalThis['__stomp_world__'] = (page, config) => ({
			ok: true,
			url: config.url,
			hasPage: Boolean(page),
		});
	`;
	const { makeWorld, useNatives } = await loadWorlds(factoryCode);
	const ops = [];
	const errors = [];
	const fakeRealm = {
		eval(code) {
			ops.push('eval');
			return new Function(code).call(this);
		},
	};
	const fakeDoc = {
		nodeName: '#document',
	};
	const fakeRoot = {
		children: [],
	};
	const fakeHost = {
		children: [],
	};
	const fakeParent = {
		children: [],
	};
	const fakeFrame = {
		tag: 'iframe',
	};

	// Point globalThis at our fake realm only via eval assignment check:
	// WORLD_FACTORY comes from src/extensions/types.ts; read it dynamically in test.
	const typesBuild = await esbuild.build({
		stdin: {
			contents: `export { WORLD_FACTORY } from './src/extensions/types.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const { WORLD_FACTORY } = await import(
		`data:text/javascript;base64,${Buffer.from(
			typesBuild.outputFiles[0].text,
		).toString('base64')}`
	);

	const realmWithFactory = {
		eval() {
			ops.push('eval');
			this[WORLD_FACTORY] = (page, config) => ({
				ok: true,
				url: config.url,
				hasPage: Boolean(page),
			});
		},
	};
	assert.ok(fakeRealm);

	useNatives({
		Reflect,
		document: fakeDoc,
		console: { error: (...a) => errors.push(a) },
		documentElement: () => fakeParent,
		createElement(_doc, tag) {
			ops.push(`create:${tag}`);
			return tag === 'iframe' ? fakeFrame : fakeHost;
		},
		attachShadow() {
			ops.push('attachShadow');
			return fakeRoot;
		},
		appendChild(node) {
			ops.push(`append:${node.tag ?? 'host'}`);
			this.children.push(node);
			return node;
		},
		removeChild(node) {
			ops.push('remove');
			const i = this.children.indexOf(node);
			if (i >= 0) this.children.splice(i, 1);
			return node;
		},
		contentWindow: () => realmWithFactory,
	});

	const world = makeWorld(
		{ window: {} },
		{ ext: '{}', channel: '/ch/', url: 'https://example.test/', token: 't' },
		(run) => {
			ops.push('hidden:enter');
			const res = run();
			ops.push('hidden:exit');
			return res;
		},
		fakeDoc,
	);
	assert.deepEqual(world, {
		ok: true,
		url: 'https://example.test/',
		hasPage: true,
	});
	assert.equal(WORLD_FACTORY in realmWithFactory, false);
	assert.equal(fakeParent.children.length, 0);
	assert.equal(errors.length, 0);
	assert.equal(ops[0], 'hidden:enter');
	assert.equal(ops[ops.length - 1], 'hidden:exit');

	// EvalError returns null silently without logging console.error.
	realmWithFactory.eval = () => {
		const err = new Error('blocked');
		err.name = 'EvalError';
		throw err;
	};
	const blocked = makeWorld(
		{ window: {} },
		{ ext: '{}', channel: '/ch/', url: 'https://example.test/', token: 't' },
		null,
		fakeDoc,
	);
	assert.equal(blocked, null);
	assert.equal(errors.length, 0);
});
