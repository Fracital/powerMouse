import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadActivation() {
	const stubPlugin = {
		name: 'activation-stubs',
		setup(build) {
			build.onResolve({ filter: /^\.\.\/modules\/Proxy$/ }, () => ({
				path: 'proxy-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /^proxy-stub$/, namespace: 'stub' }, () => ({
				contents: 'export default class ProxyModule {}',
				loader: 'js',
			}));
		},
	};
	const entry = path.join(ROOT, 'src/inject/dom/activation.ts');
	const result = await esbuild.build({
		stdin: {
			contents: `export * from ${JSON.stringify(entry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
		plugins: [stubPlugin],
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('src/inject/dom/activation.ts tracks own vs foreign activation, popup consumption, and gate bodies', async () => {
	const {
		LIFESPAN,
		activationState,
		mayOpenPopup,
		popupOpened,
		markActivation,
	} = await loadActivation();

	assert.equal(LIFESPAN, 5000);

	const origNow = Date.now;
	let fakeNow = 10000;
	Date.now = () => fakeNow;
	try {
		const gateCalls = [];
		const gatedCalls = [];
		let savedBodies = null;
		let browserActive = true;
		let browserSticky = true;
		const topWin = {};
		const client = {
			global: topWin,
			proxiedTop: topWin,
			names: { client: '__c' },
			historyActivation: {
				natives: [() => browserActive, () => browserSticky, {}],
			},
			getModule: () => ({}),
			activationGatesPart: () => ({
				activationGates: (_c, _p, bodies) => {
					gateCalls.push(bodies);
					savedBodies = bodies;
				},
				gated: (_c, fn, that, args) => {
					gatedCalls.push([fn, that, args]);
					return 'gated';
				},
				walkInput: () => {},
			}),
		};
		topWin.__c = client;

		// No note yet: browser bits and own bits match
		assert.equal(activationState(client), 1 | 2 | 4 | 8);
		assert.equal(mayOpenPopup(client), true);

		// Foreign activation masks transient and sticky and installs gates once
		markActivation(client, true, fakeNow);
		assert.equal(activationState(client), 4 | 8);
		assert.equal(mayOpenPopup(client), false);
		assert.equal(gateCalls.length, 1);

		// Second foreign activation does not reinstall gates
		markActivation(client, true, fakeNow + 10);
		assert.equal(gateCalls.length, 1);

		// Gate bodies: kind 0 always gates; kind 1/2 gate when browser bit set and own bit clear
		const nativeFn = (x) => `native:${x}`;
		assert.equal(savedBodies[0](nativeFn, null, [1]), 'gated');
		assert.equal(savedBodies[1](nativeFn, null, [2]), 'gated');
		assert.equal(savedBodies[2](nativeFn, null, [3]), 'gated');

		// Own activation restores both transient and sticky; gates call native directly
		markActivation(client, false, fakeNow + 20);
		assert.equal(activationState(client), 1 | 2 | 4 | 8);
		assert.equal(mayOpenPopup(client), true);
		assert.equal(savedBodies[1](nativeFn, null, [2]), 'native:2');
		assert.equal(savedBodies[2](nativeFn, null, [3]), 'native:3');

		// popupOpened consumes transient activation while keeping sticky
		fakeNow += 30;
		popupOpened(client);
		assert.equal(activationState(client), 2 | 4 | 8);
		assert.equal(mayOpenPopup(client), false);

		// Next own input restores transient activation
		fakeNow += 10;
		markActivation(client, false, fakeNow);
		assert.equal(mayOpenPopup(client), true);

		// Foreign-only after own expires masks transient again
		fakeNow += LIFESPAN + 1;
		markActivation(client, true, fakeNow);
		assert.equal(activationState(client), 2 | 4 | 8);
		browserActive = false;
		browserSticky = false;
		assert.equal(activationState(client), 0);
	} finally {
		Date.now = origNow;
	}
});
