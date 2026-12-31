import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleRtcInstall() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { rtcInstall } from './src/inject/dom/rtcInstall.ts';
				export { BUILD } from './src/version.ts';
			`,
			resolveDir: repoRoot,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-rtcinstall-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/\.\.\/routeURL$/ }, () => ({
						path: 'stub-ru',
						namespace: 'stub-ru',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-ru' }, () => ({
						contents: `
							export const rtcStackJS = () => 'https://proxy.test/stomp/rtcStack.js';
							export const rtcWorkerJS = () => 'https://proxy.test/stomp/rtcWorker.js';
							export const rtcModule = () => 'https://proxy.test/stomp/rtcMod.js';
						`,
						loader: 'js',
					}));
					build.onResolve({ filter: /transport\/ports$/ }, () => ({
						path: 'stub-ports',
						namespace: 'stub-ports',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-ports' }, () => ({
						contents: `
							export const privateChannel = () => [{}, {}];
							export const onPort = () => {};
							export const closePort = () => {};
						`,
						loader: 'js',
					}));
					build.onResolve({ filter: /modules\/Worker$/ }, () => ({
						path: 'stub-worker',
						namespace: 'stub-worker',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-worker' }, () => ({
						contents: `export default class WorkerModule {}`,
						loader: 'js',
					}));
					build.onResolve({ filter: /nativeErrors$/ }, () => ({
						path: 'stub-ne',
						namespace: 'stub-ne',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-ne' }, () => ({
						contents: `export const withStack = (e) => e;`,
						loader: 'js',
					}));
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

async function withFakeXHR(fn) {
	const prev = globalThis.XMLHttpRequest;
	class FakeXHR {}
	globalThis.XMLHttpRequest = FakeXHR;
	try {
		return await fn();
	} finally {
		globalThis.XMLHttpRequest = prev;
	}
}

function makeArgs({
	status = 200,
	responseText = '',
	sharedText = undefined,
	installs = new Set(),
	installNow = () => {},
} = {}) {
	const xhrCalls = [];
	const installedObj = { kind: 'installed' };
	const shared = {
		text: sharedText,
		installs,
		weakRef: WeakRef,
	};
	return {
		xhrCalls,
		shared,
		installedObj,
		args: {
			client: {
				url: {},
				config: {},
				getModule: () => ({ tag: 'worker-mod' }),
			},
			realm: {},
			shared,
			proxyModule: {},
			natives: {},
			standIns: {},
			captures: {},
			installNow,
			loading: {
				snapshot: { snap: true },
				realmEval: (code) => eval(code),
				setValues: Set.prototype.values,
				setIteratorNext: new Set().values().next,
				requestOpen(method, url, asyncFlag) {
					xhrCalls.push({ method, url, asyncFlag });
				},
				requestSend() {},
				requestStatus: () => status,
				requestText: () => responseText,
			},
		},
	};
}

test('rtcInstall fetches library, validates BUILD, caches text/api, and notifies sibling installs', async () => {
	const { rtcInstall, BUILD } = await bundleRtcInstall();
	const libSource = `
		function __stompRtcLibrary(snap) {
			return {
				api: {
					build: ${JSON.stringify(BUILD)},
					install(ctx) {
						return { installedWithSnap: snap.snap, workerURL: ctx.workerURL(), moduleURL: ctx.moduleURL() };
					},
				},
			};
		}
	`;

	let siblingCalls = 0;
	let selfCalls = 0;
	const selfInstall = () => {
		selfCalls++;
	};
	const siblingInstall = () => {
		siblingCalls++;
	};
	const throwingSibling = () => {
		throw new Error('gone');
	};
	const installs = new Set([
		new WeakRef(selfInstall),
		new WeakRef(siblingInstall),
		new WeakRef(throwingSibling),
		{ deref: () => undefined },
	]);

	await withFakeXHR(() => {
		const env = makeArgs({
			status: 200,
			responseText: libSource,
			installs,
			installNow: selfInstall,
		});
		let setVal = null;
		const out = rtcInstall(env.args, (v) => {
			setVal = v;
		});
		assert.deepEqual(env.xhrCalls, [
			{
				method: 'GET',
				url: 'https://proxy.test/stomp/rtcStack.js',
				asyncFlag: false,
			},
		]);
		assert.equal(env.shared.text, libSource);
		assert.equal(out, setVal);
		assert.equal(out.installedWithSnap, true);
		assert.equal(out.workerURL, 'https://proxy.test/stomp/rtcWorker.js');
		assert.equal(out.moduleURL, 'https://proxy.test/stomp/rtcMod.js');
		assert.equal(selfCalls, 0);
		assert.equal(siblingCalls, 1);

		// Second call reuses cached api without issuing another XHR
		const env2 = makeArgs({ status: 500, sharedText: undefined });
		const out2 = rtcInstall(env2.args, () => {});
		assert.equal(env2.xhrCalls.length, 0);
		assert.equal(out2.installedWithSnap, true);
	});
});

test('rtcInstall throws on HTTP failure and build mismatch', async () => {
	await withFakeXHR(async () => {
		const { rtcInstall } = await bundleRtcInstall();
		const httpEnv = makeArgs({ status: 404 });
		assert.throws(
			() => rtcInstall(httpEnv.args, () => {}),
			/did not load \(HTTP 404\)/,
		);
	});

	await withFakeXHR(async () => {
		const { rtcInstall } = await bundleRtcInstall();
		const mismatchText = `
			function __stompRtcLibrary() {
				return { api: { build: 'wrong-build', install: () => ({}) } };
			}
		`;
		const env = makeArgs({ status: 200, sharedText: mismatchText });
		assert.throws(() => rtcInstall(env.args, () => {}), /is of another build/);
		assert.equal(env.xhrCalls.length, 0);
	});
});
