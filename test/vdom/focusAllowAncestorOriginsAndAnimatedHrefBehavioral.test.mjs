import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function load(entry) {
	const out = await esbuild.build({
		entryPoints: [path.join(root, entry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('focusAllow computes real allow attribute across sandbox, self, origins, opaque targets, and pool mode', async () => {
	const { FOCUS_FEATURE, focusAllow } = await load(
		'src/inject/dom/focusAllow.ts',
	);
	const hidden = (g) => (g ? `${FOCUS_FEATURE} *` : `${FOCUS_FEATURE} 'none'`);

	assert.equal(
		focusAllow(null, {
			sandbox: null,
			target: 'https://a.test',
			self: 'https://a.test',
			pool: false,
			hidden,
		}),
		`${FOCUS_FEATURE} *`,
	);
	assert.equal(
		focusAllow(null, {
			sandbox: 'allow-scripts',
			target: 'https://a.test',
			self: 'https://a.test',
			pool: false,
			hidden,
		}),
		`${FOCUS_FEATURE} 'none'`,
	);
	assert.equal(
		focusAllow('camera', {
			sandbox: null,
			target: 'https://a.test',
			self: 'https://a.test',
			pool: false,
			hidden,
		}),
		`camera; ${FOCUS_FEATURE} *`,
	);
	assert.equal(
		focusAllow(`${FOCUS_FEATURE} 'self'`, {
			sandbox: 'allow-scripts',
			target: 'https://a.test',
			self: 'https://a.test',
			pool: false,
			hidden,
		}),
		`${FOCUS_FEATURE} 'src'`,
	);
	assert.equal(
		focusAllow(`${FOCUS_FEATURE} 'self'`, {
			sandbox: null,
			target: 'https://b.test',
			self: 'https://a.test',
			pool: false,
			hidden,
		}),
		`${FOCUS_FEATURE} 'none'`,
	);
	assert.equal(
		focusAllow(`${FOCUS_FEATURE} https://b.test`, {
			sandbox: null,
			target: 'https://b.test',
			self: 'https://a.test',
			pool: true,
			hidden,
		}),
		`${FOCUS_FEATURE} *`,
	);
	assert.equal(
		focusAllow(`${FOCUS_FEATURE} https://*.bad.test`, {
			sandbox: null,
			target: 'https://sub.bad.test',
			self: 'https://a.test',
			pool: false,
			hidden,
		}),
		`${FOCUS_FEATURE} https://*.bad.test`,
	);
});

test('ancestorOriginsList builds DOMStringList-like objects, caches unchanged ancestors, and hooks prototype', async () => {
	const { ancestorOriginsList } = await load(
		'src/inject/dom/ancestorOriginsList.ts',
	);
	let origins = ['https://parent.test', 'https://top.test'];
	const proto = {
		get length() {
			return 0;
		},
		item(_i) {
			return null;
		},
		contains(_s) {
			return false;
		},
	};
	const getList = ancestorOriginsList({
		origins: () => origins,
		listPrototype: () => proto,
		ownList: () => ({ length: 0 }),
		wrapFunction: (native, hook) =>
			function (...args) {
				return hook(native, this, args);
			},
	});

	const l1 = getList();
	assert.equal(getList(), l1);
	assert.equal(l1.length, 2);
	assert.equal(l1[0], 'https://parent.test');
	assert.equal(l1.item(1), 'https://top.test');
	assert.equal(l1.item(9), null);
	assert.equal(l1.contains('https://parent.test'), true);
	assert.equal(l1.contains('https://other.test'), false);

	origins = ['https://new.test'];
	const l2 = getList();
	assert.notEqual(l2, l1);
	assert.equal(l2.length, 1);
	assert.equal(l2.item(0), 'https://new.test');
});

test('animatedHref routes href and semicolon-separated values for links and binary targets', async () => {
	const [{ animatedHref }, { default: StompURL }, Codecs] = await Promise.all([
		load('src/inject/dom/animatedHref.ts'),
		load('src/StompURL.ts'),
		load('src/Codecs.ts'),
	]);
	const codec = new Codecs.Base64Codec('');
	const dir = '/stomp/tab1/';
	const base = 'https://a.test/';
	const makeEl = (attrs, localName = 'animate', parentLocal = 'a') => {
		const map = new Map(Object.entries(attrs));
		const orig = new Map();
		return {
			localName,
			parentElement: { localName: parentLocal },
			getRootNode: () => ({ getElementById: () => null }),
			hasAttribute: (k) => map.has(k),
			getAttribute: (k) => map.get(k) ?? null,
			setAttributeOG: (k, v) => orig.set(k, v),
			setAttribute: (k, v) => map.set(k, v),
			_map: map,
			_orig: orig,
		};
	};

	const valuesMap = new Map();
	const linkAnim = makeEl({
		values: '/one; #local; javascript:void(0)',
		to: '/two',
	});
	animatedHref(linkAnim, {
		moduleClient: { linkRoute: (u) => `LINK:${u.url.href}` },
		pageURL: (v) => new StompURL(new URL(v, base), codec, dir),
		animatedValues: valuesMap,
		xlinkName: () => 'xlink:href',
		ANIMATED: ['from', 'to', 'values'],
	});
	assert.equal(
		linkAnim._map.get('values'),
		'LINK:https://a.test/one; #local;LINK:javascript:void(0)',
	);
	assert.equal(linkAnim._map.get('to'), 'LINK:https://a.test/two');
	assert.equal(valuesMap.get('LINK:https://a.test/two'), '/two');

	const binAnim = makeEl({ to: '/pic.png' }, 'animate', 'image');
	animatedHref(binAnim, {
		moduleClient: { linkRoute: () => 'NO' },
		pageURL: (v) => new StompURL(new URL(v, base), codec, dir),
		animatedValues: valuesMap,
		xlinkName: () => 'xlink:href',
		ANIMATED: ['to'],
	});
	assert.ok(binAnim._map.get('to').startsWith('/stomp/tab1/binary/'));
});
