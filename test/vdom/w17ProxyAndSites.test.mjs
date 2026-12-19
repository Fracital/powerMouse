import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
	pageBundleHandler,
	shouldRefuseDirectPageBundle,
} from '../../demo/pageBundle.js';

function makeReq(headers = {}) {
	const map = new Map(
		Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]),
	);
	return {
		body: new Uint8Array(18),
		query: {},
		get(name) {
			return map.get(String(name).toLowerCase());
		},
	};
}

function makeRes() {
	return {
		statusCode: 0,
		headers: new Map(),
		payload: null,
		status(code) {
			this.statusCode = code;
			return this;
		},
		set(key, value) {
			this.headers.set(key.toLowerCase(), value);
			return this;
		},
		json(body) {
			this.payload = body;
			return this;
		},
		send(body) {
			this.payload = body;
			return this;
		},
		end(body) {
			this.payload = body;
			return this;
		},
	};
}

test('shouldRefuseDirectPageBundle guards direct /_pb fetches when proxy is active', () => {
	assert.equal(shouldRefuseDirectPageBundle(makeReq()), false);
	assert.equal(
		shouldRefuseDirectPageBundle(makeReq(), { disableDirectFetch: true }),
		true,
	);
	assert.equal(
		shouldRefuseDirectPageBundle(makeReq({ 'X-Stomp-Proxy-Active': '1' })),
		true,
	);
	assert.equal(
		shouldRefuseDirectPageBundle(makeReq({ 'X-Stomp-Proxy-Active': 'true' })),
		true,
	);
	assert.equal(
		shouldRefuseDirectPageBundle(makeReq({ 'X-Stomp-No-Direct-Bundle': '1' })),
		true,
	);
	assert.equal(
		shouldRefuseDirectPageBundle(makeReq({ 'X-Stomp-No-Direct-Bundle': '0' })),
		false,
	);
});

test('pageBundleHandler returns 503 without fetching when direct fetch is refused', async () => {
	let fetchCalled = false;
	const handler = pageBundleHandler({
		fetchImpl: async () => {
			fetchCalled = true;
			throw new Error('should not fetch');
		},
	});
	const res = makeRes();
	await handler(makeReq({ 'X-Stomp-Proxy-Active': '1' }), res);
	assert.equal(res.statusCode, 503);
	assert.equal(fetchCalled, false);
	assert.match(String(res.payload?.error ?? ''), /upstream proxy is active/i);
});

test('demo/public/pm/main.js gates /_pb and quickLoad behind savedUpstreamProxy()', () => {
	const src = readFileSync(
		resolve(import.meta.dirname, '../../demo/public/pm/main.js'),
		'utf8',
	);

	// Helper functions exist and are wired properly.
	assert.match(
		src,
		/function hasUpstreamProxy\(\)\s*\{\s*return Boolean\(savedUpstreamProxy\(\)\);\s*\}/,
	);
	assert.match(
		src,
		/function edgeBundleEnabled\(\)\s*\{\s*return !TOR_REQUESTED && !hasUpstreamProxy\(\);\s*\}/,
	);
	assert.match(
		src,
		/function effectiveQuickLoad\(\)\s*\{\s*return Boolean\(CFG\.quickLoad\) && edgeBundleEnabled\(\);\s*\}/,
	);

	// Shadow frame edgeBundle config never enables /_pb when proxy/Tor is active.
	assert.ok(!src.includes('enabled: !TOR_REQUESTED,'));
	assert.ok(src.includes('enabled: edgeBundleEnabled(),'));
	assert.ok(src.includes('readyState: effectiveQuickLoad(),'));
	assert.ok(
		src.includes('Page bundle bypassed while upstream proxy is active'),
	);

	// Both controller constructors and live toggle use effectiveQuickLoad().
	const quickLoadProps =
		src.match(/quickLoad:\s*effectiveQuickLoad\(\)/g) ?? [];
	assert.equal(quickLoadProps.length, 2);
	assert.ok(src.includes('const effective = effectiveQuickLoad();'));

	// switchWorkerMode picks activeIndex before iterating so tabs[0] is not double-navigated.
	assert.ok(
		src.includes('const activeIndex = Math.max(') &&
			src.includes('savedTabs.findIndex((entry) => entry.active)'),
	);
});
