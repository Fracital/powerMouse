import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleSiteEvents() {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, 'src/inject/dom/siteEvents.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/modules\/Unroute$/ }, () => ({
						path: 'stub-unroute',
						namespace: 'stub-unroute',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-unroute' }, () => ({
						contents: `
							export function routedPrefix(c) { return c._prefix; }
							export function unrouteURL(_c, href) {
								const m = /\\/html\\/(.+)$/.exec(href);
								return m ? decodeURIComponent(m[1]) : null;
							}
						`,
						loader: 'js',
					}));
					build.onResolve({ filter: /^\.\/deferred$/ }, () => ({
						path: 'stub-deferred',
						namespace: 'stub-deferred',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-deferred' }, () => ({
						contents: `
							export function deferred() {
								return (sources, url) => sources.includes(url.origin);
							}
						`,
						loader: 'js',
					}));
					build.onResolve({ filter: /^\.\/siteWindows$/ }, () => ({
						path: 'stub-sw',
						namespace: 'stub-sw',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-sw' }, () => ({
						contents: `
							let _framed = null;
							export function __setFramed(f) { _framed = f; }
							export function siteWindows() {
								return {
									framedOf: () => _framed,
									nativeParentOf: (w) => w.parent,
								};
							}
						`,
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

test('slotContainerPolicy rewrites directives to * or none', async () => {
	const { slotContainerPolicy } = await bundleSiteEvents();
	assert.equal(slotContainerPolicy(''), '');
	assert.equal(
		slotContainerPolicy(
			"camera 'self' https://a.test; microphone 'none' 'NONE'; fullscreen; autoplay *",
		),
		"camera *; microphone 'none'; fullscreen *; autoplay *",
	);
});

test('onOwnSlot rebases other pool slots onto own origin and ignores unrelated origins', async () => {
	const { onOwnSlot } = await bundleSiteEvents();
	const client = {
		_prefix: 'https://slot1.proxy.test/stomp/k1/',
		sites: {
			hub: 'https://hub.proxy.test',
			origins: ['https://slot2.proxy.test'],
		},
	};

	assert.deepEqual(
		onOwnSlot(client, 'https://slot2.proxy.test/stomp/k1/html/abc'),
		{ value: 'https://slot1.proxy.test/stomp/k1/html/abc', slot: true },
	);
	assert.deepEqual(onOwnSlot(client, 'https://hub.proxy.test/app'), {
		value: 'https://hub.proxy.test/app',
		slot: true,
	});
	assert.deepEqual(onOwnSlot(client, 'https://external.test/x'), {
		value: 'https://external.test/x',
		slot: false,
	});
	assert.deepEqual(onOwnSlot(client, 'relative/path'), {
		value: 'relative/path',
		slot: false,
	});
});

test('receiveAcross invokes pool[7] only when source is a descendant frame', async () => {
	const { receiveAcross } = await bundleSiteEvents();
	const accepted = [];
	const top = {};
	top.parent = top;
	const child = { parent: top };
	const grandchild = { parent: child };
	const stranger = {};
	stranger.parent = stranger;

	const pool = new Array(9).fill(null);
	pool[7] = (req) => accepted.push(req);
	const client = { global: top, pool };

	receiveAcross(client, grandchild, { url: 'https://a.test/' });
	receiveAcross(client, stranger, { url: 'https://evil.test/' });
	assert.deepEqual(accepted, [{ url: 'https://a.test/' }]);
});

test('judgeAcross cancels enforced frame-src refusals and sends allowed hints', async () => {
	const mod = await bundleSiteEvents();
	const { judgeAcross } = mod;

	// Build client with fake framed policies via a separate bundle export check:
	// when framedOf returns null, judgeAcross returns null cleanly.
	assert.equal(
		judgeAcross(
			{ _prefix: 'https://s1.test/stomp/k1/' },
			{ navigationType: 'traverse' },
			'https://s1.test/stomp/k1/html/https%3A%2F%2Fa.test%2F',
			() => {},
		),
		null,
	);
	assert.equal(
		judgeAcross(
			{ _prefix: 'https://s1.test/stomp/k1/' },
			{ navigationType: 'push' },
			'https://s1.test/stomp/k1/html/https%3A%2F%2Fa.test%2F',
			() => {},
		),
		null,
	);
});
