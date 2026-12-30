import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleAndImport(relEntry) {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, relEntry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`;
	return import(dataUrl);
}

function makeClient({
	isActive = false,
	hasBeenActive = false,
	historyNatives = null,
	proxiedTop = null,
	gatesPart = null,
	proxyMod = { tag: 'proxy-mod' },
} = {}) {
	const client = {
		activation: undefined,
		popupConsumed: undefined,
		names: { client: '__stompClient' },
		global: {
			navigator: {
				userActivation: { isActive, hasBeenActive },
			},
		},
		proxiedTop: proxiedTop ?? null,
		historyActivation: historyNatives ? { natives: historyNatives } : undefined,
		getModule: () => proxyMod,
		activationGatesPart: () => {
			if (!gatesPart) throw new Error('no deferred statement');
			return gatesPart;
		},
	};
	if (!client.proxiedTop) client.proxiedTop = client.global;
	client.global.__stompClient = client;
	return client;
}

test('activationState reflects browser bits, history natives, and foreign masking', async () => {
	const mod = await bundleAndImport('src/inject/dom/activation.ts');
	assert.equal(mod.LIFESPAN, 5000);

	// Unnoted document mirrors browser bits (1|4 transient, 2|8 sticky).
	const unnoted = makeClient({ isActive: true, hasBeenActive: true });
	assert.equal(mod.activationState(unnoted), 1 | 2 | 4 | 8);
	assert.equal(mod.mayOpenPopup(unnoted), true);

	const inactive = makeClient({ isActive: false, hasBeenActive: false });
	assert.equal(mod.activationState(inactive), 0);
	assert.equal(mod.mayOpenPopup(inactive), false);

	// historyActivation.natives overrides navigator.userActivation reads.
	const target = { a: false, s: true };
	const withNatives = makeClient({
		isActive: true,
		hasBeenActive: false,
		historyNatives: [
			function () {
				return this.a;
			},
			function () {
				return this.s;
			},
			target,
		],
	});
	assert.equal(mod.activationState(withNatives), 2 | 8);

	// Foreign activation within LIFESPAN masks transient (1) and sticky (2), keeping browser bits (4|8).
	const now = Date.now();
	const masked = makeClient({ isActive: true, hasBeenActive: true });
	mod.markActivation(masked, true, now);
	assert.equal(mod.activationState(masked), 4 | 8);
	assert.equal(mod.mayOpenPopup(masked), false);

	// Own activation within LIFESPAN restores both effective bits.
	mod.markActivation(masked, false, now);
	assert.equal(mod.activationState(masked), 1 | 2 | 4 | 8);
	assert.equal(mod.mayOpenPopup(masked), true);

	// Start activation does not mask transient (foreign stays -Infinity), only foreignSticky.
	const startOnly = makeClient({ isActive: false, hasBeenActive: true });
	mod.markActivation(startOnly, true, now, true, false);
	assert.equal(startOnly.activation.foreign, -Infinity);
	assert.equal(startOnly.activation.input, -Infinity);
	assert.equal(startOnly.activation.foreignSticky, true);
	assert.equal(mod.activationState(startOnly), 8);

	// When browser transient is active and startOnly had no foreign transient timestamp, sticky follows active.
	startOnly.global.navigator.userActivation.isActive = true;
	assert.equal(mod.activationState(startOnly), 1 | 2 | 4 | 8);
});

test('popupOpened consumes tab activation on proxiedTop until a newer input arrives', async () => {
	const mod = await bundleAndImport('src/inject/dom/activation.ts');
	const topClient = makeClient({ isActive: true, hasBeenActive: true });
	const childClient = makeClient({
		isActive: true,
		hasBeenActive: true,
		proxiedTop: topClient.global,
	});
	const t0 = Date.now() - 500;
	mod.markActivation(childClient, false, t0);
	assert.equal(mod.mayOpenPopup(childClient), true);

	mod.popupOpened(childClient);
	assert.equal(typeof topClient.popupConsumed, 'number');
	assert.equal(mod.mayOpenPopup(childClient), false);
	// Browser transient bit (4) remains set while effective transient (1) is cleared.
	assert.equal(mod.activationState(childClient) & 5, 4);

	// A newer input event after popupConsumed restores popup eligibility.
	mod.markActivation(childClient, false, topClient.popupConsumed + 10);
	assert.equal(mod.mayOpenPopup(childClient), true);
});

test('markActivation hooks gates once and gateBody delegates only when masked', async () => {
	const mod = await bundleAndImport('src/inject/dom/activation.ts');
	const calls = [];
	const gatedCalls = [];
	let walked = 0;
	const gatesPart = {
		activationGates(client, proxyMod, bodies) {
			calls.push({ client, proxyMod, bodies });
		},
		gated(client, fn, that, args) {
			gatedCalls.push({ fn, that, args });
			return 'gated-result';
		},
		walkInput() {
			walked += 1;
		},
	};
	const proxyMod = { name: 'ProxyModule' };
	const client = makeClient({
		isActive: true,
		hasBeenActive: true,
		gatesPart,
		proxyMod,
	});

	mod.noteInput(client);
	assert.equal(walked, 1);

	const noPart = makeClient();
	assert.doesNotThrow(() => mod.noteInput(noPart));

	const now = Date.now();
	mod.markActivation(client, true, now);
	mod.markActivation(client, true, now + 1);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].proxyMod, proxyMod);
	const [bodyAny, bodyTransient, bodySticky] = calls[0].bodies;

	const nativeFn = function (x) {
		return this.v + x;
	};
	const ctx = { v: 10 };

	// kind 0 always delegates to gated.
	assert.equal(bodyAny(nativeFn, ctx, [5]), 'gated-result');
	assert.equal(gatedCalls.length, 1);

	// Currently foreign-masked: both transient (4 without 1) and sticky (8 without 2) delegate.
	assert.equal(bodyTransient(nativeFn, ctx, [5]), 'gated-result');
	assert.equal(bodySticky(nativeFn, ctx, [5]), 'gated-result');
	assert.equal(gatedCalls.length, 3);

	// After own activation restores effective bits, kinds 1 and 2 call native.
	mod.markActivation(client, false, now + 2);
	assert.equal(bodyTransient(nativeFn, ctx, [5]), 15);
	assert.equal(bodySticky(nativeFn, ctx, [7]), 17);
	assert.equal(gatedCalls.length, 3);
});
