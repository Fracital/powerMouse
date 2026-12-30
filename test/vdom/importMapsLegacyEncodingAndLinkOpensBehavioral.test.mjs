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

test('routedImportMap sends integrity entries to syncBridge and routes import targets', async () => {
	const [{ routedImportMap }, { default: StompURL }, Codecs] =
		await Promise.all([
			load('src/inject/dom/importMaps.ts'),
			load('src/StompURL.ts'),
			load('src/Codecs.ts'),
		]);

	const calls = [];
	const config = {
		directory: '/stomp/tab1/',
		scope: '/stomp/',
		codec: new Codecs.Base64Codec(''),
	};
	const client = {
		directory: config.directory,
		baseHref: 'https://app.test/',
		baseURL: new StompURL('https://app.test/', config.codec, config.directory),
		config,
		syncBridge: {
			jsonAPI(url, body) {
				calls.push([url, body]);
			},
		},
	};
	const raw = JSON.stringify({
		imports: { pkg: '/lib/pkg.js' },
		integrity: { '/lib/pkg.js#frag': 'sha256-abc' },
	});
	const out = JSON.parse(routedImportMap(client, raw));
	assert.ok(out.imports.pkg.startsWith('/stomp/tab1/js:'));
	assert.equal(calls.length, 1);
	assert.equal(calls[0][0], '/stomp/tab1/sri/importmap');
	assert.deepEqual(calls[0][1], [
		['https://app.test/lib/pkg.js', 'sha256-abc'],
	]);
});

test('legacyEncoding handles legacyQuery, formEncoding, and legacyFormQuery', async () => {
	const { legacyQuery, formEncoding, legacyFormQuery } = await load(
		'src/inject/dom/legacyEncoding.ts',
	);
	const enc = {
		encoding: 'Shift_JIS',
		encode: (text) => text.replaceAll('あ', '%82%A0').replaceAll(' ', '%20'),
	};

	assert.equal(legacyQuery('https://a.test/s?q=ascii', enc), null);
	assert.equal(legacyQuery('https://a.test/s#q=あ', enc), null);
	assert.equal(
		legacyQuery('https://a.test/s?q=あ#top', enc),
		'https://a.test/s?q=%82%A0#top',
	);

	assert.equal(formEncoding(null, null), 'utf-8');
	assert.equal(formEncoding('utf-8', enc), 'utf-8');
	assert.equal(formEncoding('bogus, shift_jis', enc), 'document');
	assert.equal(formEncoding('euc-jp', enc), 'other');

	assert.equal(
		legacyFormQuery(
			[
				['k', 'あ 1'],
				['p', 'a-b_c.d*e'],
			],
			enc,
		),
		'k=%82%A0+1&p=a-b_c.d*e',
	);
});

test('linkOpens enforces sandbox popups, rel tokens, and consumes transient activation on host tab open', async () => {
	const { linkOpens } = await load('src/inject/dom/linkOpens.ts');
	const makeLink = (attrs) => ({
		getAttribute: (k) => attrs[k] ?? null,
	});
	const held = [];
	const clicks = {
		hold: (_ev, fn) => held.push(fn),
		held: () => false,
	};
	const opened = [];
	const globalObj = {
		navigator: { userActivation: { isActive: true, hasBeenActive: true } },
		open: (...args) => opened.push(['window', ...args]),
	};
	const client = {
		global: globalObj,
		proxiedTop: globalObj,
		names: { client: '$P$s' },
		baseHref: 'https://a.test/',
		config: { openTab: true },
		activation: {
			own: Date.now(),
			foreign: -Infinity,
			input: -Infinity,
			ownSticky: true,
			foreignSticky: false,
			walked: -Infinity,
			hooked: false,
		},
		encodingParse: (href, base) => new URL(href, base),
		allows: (flag) => flag === 'allow-popups' || flag === 'allow-scripts',
		openInHost: (href) => {
			opened.push(['host', href]);
			return true;
		},
		activationGatesPart: () => {
			throw new Error('none');
		},
		getModule: () => null,
	};
	globalObj.$P$s = client;

	// Sandboxed without allow-popups-to-escape-sandbox: uses noopener for _blank
	linkOpens(client, clicks, {}, makeLink({ href: '/popup' }), '_blank', true);
	assert.equal(held.length, 1);
	held.shift()();
	assert.deepEqual(opened.shift(), [
		'window',
		'https://a.test/popup',
		'_blank',
		'noopener',
	]);

	// Unsandboxed host tab open consumes activation on first click
	linkOpens(client, clicks, {}, makeLink({ href: '/tab1' }), '_blank', false);
	linkOpens(client, clicks, {}, makeLink({ href: '/tab2' }), '_blank', false);
	held.shift()();
	held.shift()();
	assert.deepEqual(opened, [['host', 'https://a.test/tab1']]);
});
