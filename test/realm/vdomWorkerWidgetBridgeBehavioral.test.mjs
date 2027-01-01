import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

function loadWidgetBridge() {
	const res = esbuild.buildSync({
		entryPoints: [path.join(ROOT, 'src/vdom/workerWidgetBridge.ts')],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	const fn = new Function(
		'exports',
		'require',
		'module',
		res.outputFiles[0].text,
	);
	fn(mod.exports, require, mod);
	return mod.exports;
}

const api = loadWidgetBridge();

test('workerWidgetBridge normalizes origins, parses postMessage args, and checks matchesTargetOrigin', () => {
	assert.equal(api.normalizeOrigin(''), 'null');
	assert.equal(api.normalizeOrigin('null'), 'null');
	assert.equal(api.normalizeOrigin('not a url'), 'null');
	assert.equal(
		api.normalizeOrigin('https://example.test:8443/path?a=1#h'),
		'https://example.test:8443',
	);

	assert.deepEqual(api.parsePostMessageArgs('https://a.test/page', ['p1']), {
		targetOrigin: 'https://a.test',
		transfer: ['p1'],
	});
	assert.deepEqual(api.parsePostMessageArgs({ transfer: ['p2'] }), {
		targetOrigin: '/',
		transfer: ['p2'],
	});
	assert.deepEqual(api.parsePostMessageArgs(undefined), {
		targetOrigin: '*',
		transfer: [],
	});
	assert.throws(() => api.parsePostMessageArgs(''), SyntaxError);
	assert.throws(
		() => api.parsePostMessageArgs('data:text/html,x'),
		SyntaxError,
	);
	assert.throws(() => api.parsePostMessageArgs(':::bad'), SyntaxError);

	assert.equal(api.matchesTargetOrigin('*', 'null', 'https://a.test'), true);
	assert.equal(
		api.matchesTargetOrigin('/', 'https://a.test/x', 'https://a.test/y'),
		true,
	);
	assert.equal(
		api.matchesTargetOrigin('/', 'https://a.test', 'https://b.test'),
		false,
	);
	assert.equal(api.matchesTargetOrigin('/', 'null', 'https://a.test'), false);
	assert.equal(
		api.matchesTargetOrigin(
			'https://b.test',
			'https://a.test',
			'https://b.test/frame',
		),
		true,
	);
	assert.equal(
		api.matchesTargetOrigin('https://b.test', 'https://a.test', 'null'),
		false,
	);
});

test('workerWidgetBridge clones payloads, detects ports, preserves fragments, and syncs dimensions', () => {
	assert.equal(api.safeCloneWidgetPayload(null), null);
	assert.equal(api.safeCloneWidgetPayload('hi'), 'hi');
	const obj = { nested: { ok: true } };
	const cloned = api.safeCloneWidgetPayload(obj);
	assert.deepEqual(cloned, obj);
	assert.notEqual(cloned, obj);
	assert.deepEqual(api.safeCloneWidgetPayload({ fn: () => 1, v: 2 }), { v: 2 });
	const cycle = {};
	cycle.self = cycle;
	const cycleClone = api.safeCloneWidgetPayload(cycle);
	assert.notEqual(cycleClone, cycle);
	assert.equal(cycleClone.self, cycleClone);

	assert.equal(api.isWidgetPortLike({ postMessage() {}, start() {} }), true);
	assert.equal(
		api.isWidgetPortLike({ postMessage() {}, onmessage: null }),
		true,
	);
	assert.equal(api.isWidgetPortLike({ postMessage() {} }), false);
	assert.equal(api.isWidgetPortLike(null), false);

	assert.equal(
		api.preserveUrlFragment(
			'https://h.test/hcaptcha.html#frame=checkbox&id=1',
			'https://h.test/final.html',
		),
		'https://h.test/final.html#frame=checkbox&id=1',
	);
	assert.equal(
		api.preserveUrlFragment(
			'https://h.test/hcaptcha.html#frame=checkbox',
			'https://h.test/final.html#',
		),
		'https://h.test/final.html#frame=checkbox',
	);
	assert.equal(
		api.preserveUrlFragment('https://h.test/a#req', 'https://h.test/b#fin'),
		'https://h.test/b#fin',
	);

	assert.equal(api.normalizeDimensionAttr('304'), '304px');
	assert.equal(api.normalizeDimensionAttr('12.5'), '12.5px');
	assert.equal(api.normalizeDimensionAttr('100%'), '100%');
	assert.equal(api.normalizeDimensionAttr('2.5rem'), '2.5rem');
	assert.equal(api.normalizeDimensionAttr('10bad'), null);
	assert.equal(api.normalizeDimensionAttr('10.'), null);
	assert.equal(api.normalizeDimensionAttr(''), null);

	const props = new Map();
	const target = {
		getAttribute: () => null,
		setAttribute: () => {},
		style: {
			cssText: '',
			setProperty: (k, v) => props.set(k, v),
			removeProperty: (k) => {
				props.delete(k);
			},
		},
	};
	api.syncIframePresentationAttribute(target, 'width', '304');
	assert.equal(props.get('width'), '304px');
	api.syncIframePresentationAttribute(target, 'width', '500', 'width: 10px;');
	assert.equal(props.get('width'), '304px');
	api.syncIframePresentationAttribute(target, 'width', '');
	assert.equal(props.has('width'), false);
});
