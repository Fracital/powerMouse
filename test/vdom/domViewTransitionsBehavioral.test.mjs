import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleAndImport(relEntry) {
	const result = await esbuild.build({
		entryPoints: [repoRoot + '/' + relEntry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

function makeEnv({
	inFrame = true,
	rootStyle = {
		'view-transition-name': 'root',
		'overflow-x': 'visible',
		'overflow-y': 'visible',
	},
	bodyStyle = {
		'overflow-x': 'auto',
		'overflow-y': 'auto',
	},
} = {}) {
	const root = { tag: 'html' };
	const body = { tag: 'body' };
	const view = { tag: 'window' };
	const doc = { view, root, body };
	const skips = [];

	const natives = {
		defaultViewGet() {
			return this.view;
		},
		documentElementGet() {
			return this.root;
		},
		bodyGet() {
			return this.body;
		},
		getComputedStyle(el) {
			return el === root ? rootStyle : bodyStyle;
		},
		getPropertyValue(prop) {
			return this[prop] ?? '';
		},
		NativePromise: Promise,
		promiseResolve: Promise.resolve,
		promiseThen: Promise.prototype.then,
		inFrame: () => inFrame,
		skip: (t) => skips.push(t),
	};

	return { doc, rootStyle, bodyStyle, skips, natives };
}

test('viewTransitionCall skips only hazardous frame transitions', async () => {
	const { viewTransitionCall } = await bundleAndImport(
		'src/inject/dom/viewTransitions.ts',
	);

	// 1. Root overflow-x: scroll in frame -> skipped.
	{
		const env = makeEnv({
			rootStyle: {
				'view-transition-name': 'root',
				'overflow-x': 'scroll',
				'overflow-y': 'visible',
			},
		});
		const call = viewTransitionCall(env.natives);
		const transition = { id: 1 };
		assert.equal(
			call(() => transition, env.doc, []),
			transition,
		);
		assert.deepEqual(env.skips, [transition]);
	}

	// 2. Root visible + body overflow-y: scroll in frame -> skipped.
	{
		const env = makeEnv({
			bodyStyle: { 'overflow-x': 'visible', 'overflow-y': 'scroll' },
		});
		const call = viewTransitionCall(env.natives);
		const transition = { id: 2 };
		call(() => transition, env.doc, []);
		assert.deepEqual(env.skips, [transition]);
	}

	// 3. Not in a frame -> not skipped.
	{
		const env = makeEnv({
			inFrame: false,
			rootStyle: {
				'view-transition-name': 'root',
				'overflow-x': 'scroll',
				'overflow-y': 'scroll',
			},
		});
		const call = viewTransitionCall(env.natives);
		call(() => ({ id: 3 }), env.doc, []);
		assert.equal(env.skips.length, 0);
	}

	// 4. view-transition-name: none -> not skipped.
	{
		const env = makeEnv({
			rootStyle: {
				'view-transition-name': 'none',
				'overflow-x': 'scroll',
				'overflow-y': 'scroll',
			},
		});
		const call = viewTransitionCall(env.natives);
		call(() => ({ id: 4 }), env.doc, []);
		assert.equal(env.skips.length, 0);
	}

	// 5. Root hidden masks body scroll -> not skipped.
	{
		const env = makeEnv({
			rootStyle: {
				'view-transition-name': 'root',
				'overflow-x': 'hidden',
				'overflow-y': 'hidden',
			},
			bodyStyle: { 'overflow-x': 'scroll', 'overflow-y': 'scroll' },
		});
		const call = viewTransitionCall(env.natives);
		call(() => ({ id: 5 }), env.doc, []);
		assert.equal(env.skips.length, 0);
	}
});

test('viewTransitionCall wraps function and dictionary update callbacks and re-checks after update', async () => {
	const { viewTransitionCall } = await bundleAndImport(
		'src/inject/dom/viewTransitions.ts',
	);

	// Function callback: safe before update, becomes hazardous during update.
	{
		const env = makeEnv();
		const call = viewTransitionCall(env.natives);
		let capturedUpdate;
		const transition = { id: 'fn' };
		call(
			(update) => {
				capturedUpdate = update;
				return transition;
			},
			env.doc,
			[
				() => {
					env.rootStyle['overflow-y'] = 'scroll';
					return 'done';
				},
			],
		);
		assert.equal(env.skips.length, 0);
		assert.equal(await capturedUpdate(), 'done');
		assert.deepEqual(env.skips, [transition]);
	}

	// Dictionary options: preserves types when present, omits when undefined.
	{
		const env = makeEnv();
		const call = viewTransitionCall(env.natives);
		let seenOpts;
		call(
			(opts) => {
				seenOpts = opts;
				return { id: 'dict1' };
			},
			env.doc,
			[{ types: ['slide'], update: () => 42 }],
		);
		assert.deepEqual(seenOpts.types, ['slide']);
		assert.equal(await seenOpts.update(), 42);

		let seenOpts2;
		call(
			(opts) => {
				seenOpts2 = opts;
				return { id: 'dict2' };
			},
			env.doc,
			[{ update: () => 99 }],
		);
		assert.equal(Object.hasOwn(seenOpts2, 'types'), false);
		assert.equal(await seenOpts2.update(), 99);
	}
});
