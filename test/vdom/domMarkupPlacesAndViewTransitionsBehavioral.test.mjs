import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const built = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('markupScriptSite locates inline scripts in markup and strips query/fragment', async () => {
	const { markupScriptSite } = await loadModule(
		'src/inject/dom/markupPlaces.ts',
	);
	const client = {
		url: { url: new URL('https://example.test/page?a=1#frag') },
		markupSoFar:
			'<!doctype html>\n<html><body>\n<!-- <script>fake</script> -->\n<script>const x = 1;\nconst y = 2;</script>\n</body></html>',
	};

	const site = markupScriptSite(client, 'const x = 1;\nconst y = 2;');
	assert.deepEqual(site, ['https://example.test/page', 4, 9]);
	assert.equal(markupScriptSite(client, 'missing'), undefined);
});

test('viewTransitionCall skips hazardous frame transitions and leaves safe ones alone', async () => {
	const { viewTransitionCall } = await loadModule(
		'src/inject/dom/viewTransitions.ts',
	);

	const runCase = async ({ inFrame, rootStyle, bodyStyle, arg }) => {
		let skipped = 0;
		const transition = { id: 1 };
		let capturedArgs;
		const hook = viewTransitionCall({
			defaultViewGet: () => ({}),
			documentElementGet: () => ({ tag: 'html' }),
			bodyGet: () => ({ tag: 'body' }),
			getComputedStyle: (el) => (el.tag === 'html' ? rootStyle : bodyStyle),
			getPropertyValue: function (prop) {
				return this[prop] ?? '';
			},
			NativePromise: Promise,
			promiseResolve: Promise.resolve,
			promiseThen: Promise.prototype.then,
			inFrame: () => inFrame,
			skip: () => {
				skipped++;
			},
		});
		const ret = hook(
			function (...a) {
				capturedArgs = a;
				return transition;
			},
			{},
			[arg],
		);
		assert.equal(ret, transition);
		return { skipped, capturedArgs };
	};

	// Frame with root overflow-x: scroll triggers skip.
	const r1 = await runCase({
		inFrame: true,
		rootStyle: {
			'view-transition-name': 'root',
			'overflow-x': 'scroll',
			'overflow-y': 'visible',
		},
		bodyStyle: {},
		arg: () => {},
	});
	assert.equal(r1.skipped, 1);

	// Frame with root visible and body overflow-y: scroll triggers skip.
	const r2 = await runCase({
		inFrame: true,
		rootStyle: {
			'view-transition-name': 'root',
			'overflow-x': 'visible',
			'overflow-y': 'visible',
		},
		bodyStyle: { 'overflow-x': 'visible', 'overflow-y': 'scroll' },
		arg: { types: ['slide'], update: () => 42 },
	});
	assert.equal(r2.skipped, 1);
	assert.deepEqual(r2.capturedArgs[0].types, ['slide']);

	// Root with view-transition-name: none does not skip.
	const r3 = await runCase({
		inFrame: true,
		rootStyle: {
			'view-transition-name': 'none',
			'overflow-x': 'scroll',
			'overflow-y': 'scroll',
		},
		bodyStyle: {},
		arg: () => {},
	});
	assert.equal(r3.skipped, 0);

	// Top-level window (not in frame) never skips.
	const r4 = await runCase({
		inFrame: false,
		rootStyle: {
			'view-transition-name': 'root',
			'overflow-x': 'scroll',
			'overflow-y': 'scroll',
		},
		bodyStyle: {},
		arg: () => {},
	});
	assert.equal(r4.skipped, 0);
});
