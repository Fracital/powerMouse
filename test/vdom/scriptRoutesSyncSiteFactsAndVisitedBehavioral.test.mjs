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

test('scriptRoutes handles postMessageMethod, module types, specifiers, importKind, and speculation rules', async () => {
	const [sr, { default: StompURL }, Codecs] = await Promise.all([
		load('src/scriptRoutes.ts'),
		load('src/StompURL.ts'),
		load('src/Codecs.ts'),
	]);

	assert.equal(sr.postMessageMethod(null, true), undefined);
	assert.throws(() => sr.postMessageMethod(null, false), TypeError);
	assert.throws(() => sr.postMessageMethod({}, false), TypeError);
	const fn = () => 1;
	assert.equal(sr.postMessageMethod({ postMessage: fn }), fn);

	assert.equal(sr.isModuleType('genericModule'), true);
	assert.equal(sr.isModuleType('workerModule'), true);
	assert.equal(sr.isModuleType('workletModule'), true);
	assert.equal(sr.isModuleType('worker'), false);

	assert.equal(sr.stripSpecifier('  ht\rtp://a.test/x\n'), 'http://a.test/x');
	assert.equal(sr.isBareSpecifier('react'), true);
	assert.equal(sr.isBareSpecifier('  ht\rtp://a.test/x'), false);
	assert.equal(sr.isBareSpecifier('./rel.js'), false);

	const config = {
		directory: '/stomp/tab1/',
		scope: '/stomp/',
		codec: new Codecs.Base64Codec(''),
	};
	const base = new StompURL('https://a.test/', config.codec, config.directory);
	const res = new StompURL(
		'https://a.test/mod.js',
		config.codec,
		config.directory,
	);
	assert.ok(
		sr
			.routeImport(res, base, config, 'genericModule', 'json')
			.includes('/binary/'),
	);
	assert.ok(
		sr.routeImport(res, base, config, 'genericModule', 'css').includes('/css/'),
	);
	const custom = sr.withImportKind('sw:v1', () =>
		sr.routeImport(res, base, config, 'genericModule', undefined),
	);
	assert.ok(custom.includes('/sw:v1/'));

	const marked = sr.markedSpeculationRules('{"prefetch":[]}');
	assert.equal(sr.parsedSpeculationRules(marked), '{"prefetch":[]}');
	assert.equal(sr.parsedSpeculationRules('{}'), null);
	assert.equal(sr.isSpeculationRules(' SpeculationRules '), true);
	assert.equal(sr.isSpeculationRules('module'), false);
});

test('syncAsk exposes constants and syncHeaders normalizes arrays, Headers, and objects', async () => {
	const [
		{ SYNC_ANSWER_HEADER, SYNC_PROBE_HEADER, SYNC_ASK_MS },
		{ headersRecord },
	] = await Promise.all([load('src/syncAsk.ts'), load('src/syncHeaders.ts')]);

	assert.equal(SYNC_ANSWER_HEADER, 'x-stomp-sync-answer');
	assert.equal(SYNC_PROBE_HEADER, 'x-stomp-sync-probe');
	assert.ok(SYNC_ASK_MS > 0 && SYNC_ASK_MS < 1000);

	assert.equal(headersRecord(null), undefined);
	assert.equal(headersRecord(undefined), undefined);

	const fromPairs = headersRecord([
		['X-Test', '1'],
		['x-test', '2'],
		['Accept', '*/*'],
	]);
	assert.equal(fromPairs['x-test'], '1, 2');
	assert.equal(fromPairs['accept'], '*/*');

	const fromHeaders = headersRecord(new Headers({ 'X-One': 'a' }));
	assert.equal(fromHeaders['x-one'], 'a');

	const fromObj = headersRecord({ 'X-A': '1', 'x-a': '2' });
	assert.equal(fromObj['x-a'], '1, 2');
});

test('siteFacts encodes and validates per-label spans and rejects malformed tables', async () => {
	const { siteFacts, readSiteFacts } = await load('src/siteFacts.ts');
	const lookups = {
		getDomain(host) {
			if (host === 'www.example.co.uk' || host === 'example.co.uk')
				return 'example.co.uk';
			return null;
		},
		getPublicSuffix(host) {
			if (host.endsWith('co.uk')) return 'co.uk';
			return 'uk';
		},
	};

	assert.equal(siteFacts('', lookups), null);
	const facts = siteFacts('www.example.co.uk', lookups);
	assert.ok(Array.isArray(facts));
	assert.deepEqual(readSiteFacts(facts), [
		['www.example.co.uk', ['example.co.uk', 'co.uk']],
		['example.co.uk', ['example.co.uk', 'co.uk']],
		['co.uk', [null, 'co.uk']],
		['uk', [null, 'uk']],
	]);
	assert.equal(readSiteFacts(['']), null);
	assert.equal(readSiteFacts(['a.test', 0, 1]), null);
	assert.equal(
		siteFacts('a.test', {
			getDomain: () => 'wrong.test',
			getPublicSuffix: () => 'test',
		}),
		null,
	);
});

test('visited encodes, parses, and matches link routes across opaque, same-site, and cross-site contexts', async () => {
	const [v, Codecs] = await Promise.all([
		load('src/visited.ts'),
		load('src/Codecs.ts'),
	]);
	const codec = new Codecs.Base64Codec('');
	const scope = '/stomp/';
	const ps = (host) => {
		const parts = host.split('.');
		return parts.length >= 2 ? parts.slice(-1)[0] : null;
	};

	const opaque = v.opaqueContext('abc123');
	assert.equal(v.contextText({ frame: 'null', top: opaque }, ps), opaque);

	const selfCtx = v.selfContext(new URL('https://example.com/page'), ps);
	assert.equal(v.makesSelfLink(selfCtx), true);
	assert.equal(v.contextText(selfCtx, ps), 'https://example.com');

	const subCtx = v.selfContext(new URL('https://www.example.com/page'), ps);
	assert.equal(v.makesSelfLink(subCtx), false);
	assert.equal(v.sameContext(selfCtx, subCtx), false);

	const cross = { frame: 'https://frame.test', top: 'https://top.test' };
	const crossText = v.contextText(cross, ps);
	assert.equal(crossText, 'https://frame.test^https://top.test');

	const route = v.linkRoute(
		scope,
		codec,
		crossText,
		new URL('https://dest.test/p?q=1#sec'),
	);
	assert.equal(v.isLinkRoute(route, scope), true);
	assert.equal(v.isLinkRoute('/stomp/tab1/html/x', scope), false);

	const parsed = v.parseLinkRoute(route, codec, scope, ps);
	assert.ok(parsed);
	assert.deepEqual(parsed.context, cross);
	assert.equal(parsed.url.href, 'https://dest.test/p?q=1#sec');
	assert.equal(v.parseLinkRoute('/stomp/~/bad/path', codec, scope, ps), null);
});
