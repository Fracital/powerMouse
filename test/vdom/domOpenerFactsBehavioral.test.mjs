import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleOpenerFacts() {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, 'src/inject/dom/openerFacts.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-context',
				setup(build) {
					build.onResolve({ filter: /^\.\/modules\/Context$/ }, () => ({
						path: 'stub-context',
						namespace: 'stub-context',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-context' }, () => ({
						contents: `
							export function initialBlank(win) {
								return Boolean(win.__isInitialBlank);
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

const CLIENT_KEY = '__stompClient';

function makeClient({
	nested = false,
	slotMark = null,
	credentiallessNonce = null,
	originKey = 'https://a.test',
	coop = ['', ''],
	hasFrameNamed = () => false,
	baseTarget = null,
	proxiedTop = null,
	realTop = null,
} = {}) {
	const selfWin = {};
	const client = {
		isDOM: true,
		names: { client: CLIENT_KEY },
		nested,
		slotMark,
		credentiallessNonce,
		originKey,
		scriptFacts: { coop },
		hasFrameNamed,
		proxiedTop: proxiedTop ?? selfWin,
		global: {
			top: realTop ?? selfWin,
			document: {
				querySelector(sel) {
					if (sel === 'base[target]' && baseTarget !== null) {
						return { getAttribute: () => baseTarget };
					}
					return null;
				},
			},
		},
	};
	selfWin[CLIENT_KEY] = client;
	return { client, win: selfWin };
}

test('opensWithoutOpener handles nested mark, credentialless, COOP cross-origin, and throwing top', async () => {
	const { opensWithoutOpener } = await bundleOpenerFacts();

	const { client: nested } = makeClient({
		nested: true,
		slotMark: { topOpenerSameOrigin: true },
	});
	assert.equal(opensWithoutOpener(nested), true);

	const { client: cred } = makeClient({ credentiallessNonce: 'n1' });
	assert.equal(opensWithoutOpener(cred), true);

	const { win: topWin } = makeClient({
		originKey: 'https://top.test',
		coop: ['same-origin', 'same-origin'],
	});
	const { client: crossChild } = makeClient({
		originKey: 'https://other.test',
		proxiedTop: topWin,
	});
	assert.equal(opensWithoutOpener(crossChild), true);

	const { client: sameChild } = makeClient({
		originKey: 'https://top.test',
		proxiedTop: topWin,
	});
	assert.equal(opensWithoutOpener(sameChild), false);

	// Top document itself never triggers cross-origin child isolation
	const { client: topSelf } = makeClient({
		originKey: 'https://top.test',
		coop: ['same-origin', 'same-origin'],
	});
	assert.equal(opensWithoutOpener(topSelf), false);

	// Cross-origin real window throwing on property read returns false
	const throwingWin = new Proxy(
		{},
		{
			get() {
				throw new Error('SecurityError');
			},
		},
	);
	const { client: throwChild } = makeClient({ proxiedTop: throwingWin });
	assert.equal(opensWithoutOpener(throwChild), false);

	// Non-DOM entry under client key is ignored
	const { client: nonDomChild } = makeClient({
		proxiedTop: { [CLIENT_KEY]: { isDOM: false } },
	});
	assert.equal(opensWithoutOpener(nonDomChild), false);
});

test('openerFacts creator facts for opening=true inherit and escalate COOP correctly', async () => {
	const { openerFacts } = await bundleOpenerFacts();

	const { win: realTopWin } = makeClient({
		originKey: 'https://real.test',
		coop: ['same-origin', 'same-origin-allow-popups'],
	});
	const { win: proxiedTopWin } = makeClient({
		originKey: 'https://top.test',
		coop: ['same-origin', 'same-origin'],
	});

	// Same origin as proxiedTop inherits top policy and real top's policy
	const { client: same } = makeClient({
		originKey: 'https://top.test',
		proxiedTop: proxiedTopWin,
		realTop: realTopWin,
	});
	assert.deepEqual(
		openerFacts(same, true, () => null),
		[true, 'same-origin', 'https://top.test', 'same-origin-allow-popups'],
	);

	// Cross-origin child under same-origin proxiedTop escalates to top's policy and origin
	const { client: cross } = makeClient({
		originKey: 'https://sub.test',
		proxiedTop: proxiedTopWin,
		realTop: realTopWin,
	});
	assert.deepEqual(
		openerFacts(cross, true, () => null),
		[true, 'same-origin', 'https://top.test', 'same-origin-allow-popups'],
	);

	// Null originKey serializes as 'null', throwing realTop yields ''
	const { client: opaque } = makeClient({
		originKey: null,
		coop: ['unsafe-none', 'unsafe-none'],
	});
	Object.defineProperty(opaque.global, 'top', {
		get() {
			throw new Error('SecurityError');
		},
	});
	assert.deepEqual(
		openerFacts(opaque, true, () => null),
		[true, '', 'null', ''],
	);
});

test('openerFacts resolves target tuples via SAME_FRAME, base[target], modifier, and hasFrameNamed', async () => {
	const { openerFacts } = await bundleOpenerFacts();

	const { client: blankTarget } = makeClient({
		originKey: 'https://a.test',
		coop: ['same-origin', 'same-origin'],
	});
	// _blank opens a new window -> creator facts [true, ...]
	assert.deepEqual(
		openerFacts(blankTarget, ['_blank', false], () => null),
		[true, 'same-origin', 'https://a.test', 'same-origin'],
	);
	// _self stays in the same frame -> [false, ...]
	assert.deepEqual(
		openerFacts(blankTarget, ['_self', false], () => null),
		[false, 'same-origin', 'https://a.test', 'same-origin'],
	);
	// modifier forces a new window even for _self
	assert.deepEqual(
		openerFacts(blankTarget, ['_self', true], () => null),
		[true, 'same-origin', 'https://a.test', 'same-origin'],
	);

	// base[target] fallback when target is null
	const { client: withBase } = makeClient({
		originKey: 'https://b.test',
		coop: ['unsafe-none', 'unsafe-none'],
		baseTarget: 'PopWin',
	});
	assert.deepEqual(
		openerFacts(withBase, [null, false], () => null),
		[true, 'unsafe-none', 'https://b.test', 'unsafe-none'],
	);

	// hasFrameNamed matches lowercased name -> same frame
	const seenNames = [];
	const { client: withNamedFrame } = makeClient({
		originKey: 'https://b.test',
		coop: ['unsafe-none', 'unsafe-none'],
		hasFrameNamed: (n) => {
			seenNames.push(n);
			return n === 'popwin';
		},
	});
	assert.deepEqual(
		openerFacts(withNamedFrame, ['PopWin', false], () => null),
		[false, 'unsafe-none', 'https://b.test', 'unsafe-none'],
	);
	assert.deepEqual(seenNames, ['popwin']);
});

test('openerFacts handles initialBlank opener lookup and missing/throwing top', async () => {
	const { openerFacts } = await bundleOpenerFacts();

	const { client: creator, win: creatorWin } = makeClient({
		originKey: 'https://creator.test',
		coop: ['same-origin', 'same-origin-allow-popups'],
	});
	void creator;

	const { client: popup, win: popupWin } = makeClient({
		originKey: 'https://popup.test',
		coop: ['unsafe-none', 'unsafe-none'],
	});
	popupWin.__isInitialBlank = true;

	assert.deepEqual(
		openerFacts(popup, undefined, function () {
			assert.equal(this, popupWin);
			return creatorWin;
		}),
		[true, 'same-origin', 'https://creator.test', 'same-origin-allow-popups'],
	);

	// Throwing nativeOpener yields undefined
	assert.equal(
		openerFacts(popup, undefined, () => {
			throw new Error('torn down');
		}),
		undefined,
	);

	// Throwing global.top yields undefined
	const { client: badTop } = makeClient();
	Object.defineProperty(badTop.global, 'top', {
		get() {
			throw new Error('SecurityError');
		},
	});
	assert.equal(
		openerFacts(badTop, undefined, () => null),
		undefined,
	);

	// Missing top client yields undefined
	const { client: orphan } = makeClient({ realTop: {} });
	assert.equal(
		openerFacts(orphan, undefined, () => null),
		undefined,
	);
});
