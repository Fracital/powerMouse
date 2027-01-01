import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadOpenerFacts() {
	const result = await esbuild.build({
		entryPoints: ['src/inject/dom/openerFacts.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		plugins: [
			{
				name: 'stub-context',
				setup(build) {
					build.onResolve({ filter: /^\.\/modules\/Context$/ }, () => ({
						path: 'context-stub',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: `
							export function initialBlank(context) {
								try {
									return context.location.href === 'about:blank';
								} catch {
									return false;
								}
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
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

const CLIENT_KEY = '__stompClient';

function makeClient({
	originKey = 'https://a.example',
	coop,
	nested = false,
	slotMark,
	credentiallessNonce = null,
	proxiedTop,
	globalTop,
	baseTarget = null,
	namedFrames = [],
	isDOM = true,
} = {}) {
	const win = {
		location: { href: `${originKey ?? 'about:blank'}/` },
	};
	const client = {
		isDOM,
		names: { client: CLIENT_KEY },
		originKey,
		scriptFacts: coop ? { coop } : {},
		nested,
		slotMark,
		credentiallessNonce,
		proxiedTop: proxiedTop ?? win,
		global: {
			top: globalTop ?? win,
			document: {
				querySelector(sel) {
					if (sel !== 'base[target]' || baseTarget === null) return null;
					return {
						getAttribute: (name) => (name === 'target' ? baseTarget : null),
					};
				},
			},
		},
		hasFrameNamed(name) {
			return namedFrames.includes(name);
		},
		win,
	};
	win[CLIENT_KEY] = client;
	return client;
}

test('opensWithoutOpener handles nested slot marks, credentialless frames, and COOP tops', async () => {
	const { opensWithoutOpener } = await loadOpenerFacts();

	assert.equal(
		opensWithoutOpener(
			makeClient({ nested: true, slotMark: { topOpenerSameOrigin: true } }),
		),
		true,
	);
	assert.equal(
		opensWithoutOpener(
			makeClient({ nested: true, slotMark: { topOpenerSameOrigin: false } }),
		),
		false,
	);
	assert.equal(
		opensWithoutOpener(makeClient({ credentiallessNonce: 'nonce-1' })),
		true,
	);

	const sameOriginTop = makeClient({
		originKey: 'https://top.example',
		coop: ['same-origin', 'same-origin'],
	});
	// Top itself does not trigger cross-origin rule.
	assert.equal(opensWithoutOpener(sameOriginTop), false);
	// Same-origin subframe under same-origin COOP top keeps opener.
	assert.equal(
		opensWithoutOpener(
			makeClient({
				originKey: 'https://top.example',
				proxiedTop: sameOriginTop.win,
			}),
		),
		false,
	);
	// Cross-origin subframe under same-origin COOP top opens without opener.
	assert.equal(
		opensWithoutOpener(
			makeClient({
				originKey: 'https://child.example',
				proxiedTop: sameOriginTop.win,
			}),
		),
		true,
	);

	// Throwing proxiedTop getter or non-DOM entry returns false.
	const throwingTop = {};
	Object.defineProperty(throwingTop, CLIENT_KEY, {
		get() {
			throw new Error('cross-origin');
		},
	});
	assert.equal(
		opensWithoutOpener(makeClient({ proxiedTop: throwingTop })),
		false,
	);
	assert.equal(
		opensWithoutOpener(
			makeClient({ proxiedTop: { [CLIENT_KEY]: { isDOM: false } } }),
		),
		false,
	);
	const allowPopupsTop = makeClient({
		originKey: 'https://top.example',
		coop: ['same-origin-allow-popups', ''],
	});
	assert.equal(
		opensWithoutOpener(
			makeClient({
				originKey: 'https://child.example',
				proxiedTop: allowPopupsTop.win,
			}),
		),
		false,
	);
});

test('openerFacts resolves target/modifier opening, creatorFacts, and initial about:blank tops', async () => {
	const { openerFacts } = await loadOpenerFacts();

	const top = makeClient({
		originKey: 'https://top.example',
		coop: ['same-origin', 'same-origin-allow-popups'],
	});
	const child = makeClient({
		originKey: 'https://child.example',
		proxiedTop: top.win,
		globalTop: top.win,
		namedFrames: ['sidebar'],
	});

	// Cross-origin creator under same-origin COOP top adopts top policy and origin.
	assert.deepEqual(
		openerFacts(child, true, () => null),
		[true, 'same-origin', 'https://top.example', 'same-origin-allow-popups'],
	);

	// Explicit same-frame target (case-insensitive) and named frame stay in-window.
	assert.deepEqual(
		openerFacts(child, ['_SELF', false], () => null),
		[false, 'same-origin', 'https://top.example', 'same-origin-allow-popups'],
	);
	assert.deepEqual(
		openerFacts(child, ['sidebar', false], () => null),
		[false, 'same-origin', 'https://top.example', 'same-origin-allow-popups'],
	);

	// Unknown target or modifier opens a popup.
	assert.deepEqual(
		openerFacts(child, ['newtab', false], () => null),
		[true, 'same-origin', 'https://top.example', 'same-origin-allow-popups'],
	);
	assert.deepEqual(
		openerFacts(child, ['_self', true], () => null),
		[true, 'same-origin', 'https://top.example', 'same-origin-allow-popups'],
	);

	// Base target fallback when target is null.
	const withBlankBase = makeClient({
		originKey: null,
		proxiedTop: makeClient({
			originKey: 'https://other.example',
			coop: ['unsafe-none', ''],
		}).win,
		baseTarget: '_blank',
	});
	assert.deepEqual(
		openerFacts(withBlankBase, [null, false], () => null),
		[true, '', 'null', ''],
	);

	// Cross-origin global.top getter falls back to '' for real policy.
	const opaqueRealTop = makeClient({
		originKey: 'https://same.example',
		coop: ['same-origin-allow-popups', 'same-origin'],
	});
	Object.defineProperty(opaqueRealTop.global, 'top', {
		get() {
			throw new Error('cross-origin host');
		},
	});
	assert.deepEqual(
		openerFacts(opaqueRealTop, true, () => null),
		[true, 'same-origin-allow-popups', 'https://same.example', ''],
	);
	assert.equal(
		openerFacts(opaqueRealTop, undefined, () => null),
		undefined,
	);

	// Initial about:blank top delegates to its opener's creatorFacts.
	const blankTop = makeClient({ originKey: 'https://blank.example' });
	blankTop.win.location.href = 'about:blank';
	let calledOnBlankTop = false;
	const openerWin = top.win;
	assert.deepEqual(
		openerFacts(blankTop, undefined, function () {
			calledOnBlankTop = this === blankTop.win;
			return openerWin;
		}),
		[true, 'same-origin', 'https://top.example', 'same-origin-allow-popups'],
	);
	assert.equal(calledOnBlankTop, true);

	// Throwing nativeOpener on initial about:blank returns undefined.
	assert.equal(
		openerFacts(blankTop, undefined, () => {
			throw new Error('torn down');
		}),
		undefined,
	);
});
