import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleXhrParse() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export * from './src/inject/dom/xhrParse.ts';
				export { ECHO_ROUTE } from './src/transport/messages';
				export { default as DOMAttributesModule } from './src/inject/dom/modules/DOMAttributes';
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
				name: 'stub-xhrparse-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/trusted$/ }, () => ({
						path: 'stub-trusted',
						namespace: 'stub-trusted',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-trusted' }, () => ({
						contents: `export function trustedHTML(s) { return s; }`,
						loader: 'js',
					}));
					build.onResolve({ filter: /^\.\.\/xhrText$/ }, () => ({
						path: 'stub-xhrtext',
						namespace: 'stub-xhrtext',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-xhrtext' }, () => ({
						contents: `
							export function decodeText(bytes, _charset, _xml) {
								return new TextDecoder().decode(bytes);
							}
						`,
						loader: 'js',
					}));
					build.onResolve({ filter: /DOMAttributes$/ }, () => ({
						path: 'stub-domattrs',
						namespace: 'stub-domattrs',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-domattrs' }, () => ({
						contents: `export default class DOMAttributesModule {}`,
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

function makeRealm({
	refused = false,
	uncontrolled = false,
	toBase64 = undefined,
	parserError = false,
	xhrDoc = { kind: 'xhr-doc' },
	xhrXml = { kind: 'xhr-xml' },
} = {}) {
	const xhrCalls = [];
	const parseCalls = [];
	let loadendFn = null;

	class FakeXHR {
		constructor() {
			this.events = {};
		}
	}

	const client = {
		global: { location: { href: 'https://proxy.test/stomp/k1/html/a' } },
		directory: '/stomp/k1/',
		originOf: () => 'https://proxy.test',
		browserRefuses: () => refused,
		getModule: () => ({ uncontrolled: () => uncontrolled }),
	};

	const realm = {
		client,
		RealmXHR: FakeXHR,
		realmOpen(method, url, asyncFlag) {
			xhrCalls.push({ op: 'open', method, url, asyncFlag });
		},
		realmSetType(type) {
			xhrCalls.push({ op: 'setType', type });
		},
		realmListen(name, fn) {
			xhrCalls.push({ op: 'listen', name });
			if (name === 'loadend') loadendFn = fn;
		},
		realmSend(...args) {
			xhrCalls.push({ op: 'send', args });
		},
		realmResponse() {
			return xhrDoc;
		},
		realmResponseXML() {
			return xhrXml;
		},
		realmBtoa(binary) {
			return Buffer.from(binary, 'latin1').toString('base64');
		},
		toBase64,
		RealmDOMParser: class {},
		realmParse(text, type) {
			parseCalls.push({ text, type });
			return { kind: 'parsed-doc', type, text };
		},
		realmQuery(sel) {
			return sel === 'parsererror' && parserError ? { tag: 'err' } : null;
		},
	};

	return {
		realm,
		xhrCalls,
		parseCalls,
		fireLoadend: () => loadendFn?.(),
	};
}

test('responseParser uses data: URL for sync document and async XML, filtering unsafe charset', async () => {
	const { responseParser } = await bundleXhrParse();
	const bytes = new TextEncoder().encode('<ok/>').buffer;

	const syncRun = makeRealm();
	const parseSync = responseParser(syncRun.realm);
	let gotSync = null;
	parseSync(bytes, 'text/html', 'utf-8', true, true, (d) => (gotSync = d));
	assert.deepEqual(gotSync, { kind: 'xhr-doc' });
	assert.deepEqual(syncRun.xhrCalls, [
		{
			op: 'open',
			method: 'GET',
			url: `data:text/html;charset=utf-8;base64,${Buffer.from('<ok/>').toString('base64')}`,
			asyncFlag: false,
		},
		{ op: 'setType', type: 'document' },
		{ op: 'send', args: [] },
	]);

	const asyncRun = makeRealm({
		toBase64() {
			return 'CUSTOM_B64';
		},
	});
	const parseAsync = responseParser(asyncRun.realm);
	let gotAsync = 'unset';
	parseAsync(bytes, 'text/xml', 'bad;charset', false, false, (d) => {
		gotAsync = d;
	});
	assert.equal(gotAsync, 'unset');
	assert.equal(asyncRun.xhrCalls[0].url, 'data:text/xml;base64,CUSTOM_B64');
	assert.equal(asyncRun.xhrCalls[0].asyncFlag, true);
	asyncRun.fireLoadend();
	assert.deepEqual(gotAsync, { kind: 'xhr-xml' });
});

test('responseParser echoes raw bytes via ECHO_ROUTE when connect-src refuses data:', async () => {
	const { responseParser, ECHO_ROUTE } = await bundleXhrParse();
	const bytes = new TextEncoder().encode('<p>hi</p>').buffer;
	const run = makeRealm({ refused: true });
	const parse = responseParser(run.realm);

	let got = null;
	parse(bytes, 'text/html', 'utf-8', true, false, (d) => (got = d));
	assert.equal(got, null);
	assert.deepEqual(run.xhrCalls[0], {
		op: 'open',
		method: 'POST',
		url: `https://proxy.test/stomp/k1/${ECHO_ROUTE}/${encodeURIComponent('text/html;charset=utf-8')}`,
		asyncFlag: true,
	});
	assert.deepEqual(run.xhrCalls[1], { op: 'setType', type: 'document' });
	assert.deepEqual(run.xhrCalls[3], { op: 'send', args: [bytes] });
	run.fireLoadend();
	assert.deepEqual(got, { kind: 'xhr-doc' });
});

test('responseParser falls back to DOMParser when data: is refused and sync or uncontrolled', async () => {
	const { responseParser } = await bundleXhrParse();
	const htmlBytes = new TextEncoder().encode('<b>x</b>').buffer;
	const xmlBytes = new TextEncoder().encode('<rss/>').buffer;

	const run = makeRealm({ refused: true });
	const parse = responseParser(run.realm);

	// text/html with asDocument=false -> null
	let got = 'unset';
	parse(htmlBytes, 'text/html', 'utf-8', false, true, (d) => (got = d));
	assert.equal(got, null);

	// text/html with asDocument=true -> parsed text/html
	parse(htmlBytes, 'text/html', 'utf-8', true, true, (d) => (got = d));
	assert.deepEqual(got, {
		kind: 'parsed-doc',
		type: 'text/html',
		text: '<b>x</b>',
	});

	// Unknown XML type maps to application/xml
	parse(
		xmlBytes,
		'application/rss+xml',
		'utf-8',
		false,
		true,
		(d) => (got = d),
	);
	assert.deepEqual(got, {
		kind: 'parsed-doc',
		type: 'application/xml',
		text: '<rss/>',
	});

	// parsererror yields null
	const errRun = makeRealm({
		refused: true,
		uncontrolled: true,
		parserError: true,
	});
	const parseErr = responseParser(errRun.realm);
	let errDoc = 'unset';
	parseErr(xmlBytes, 'text/xml', 'utf-8', false, false, (d) => (errDoc = d));
	assert.equal(errDoc, null);
});

test('responseParser reports null when browserRefuses, RealmXHR, or open throws', async () => {
	const { responseParser } = await bundleXhrParse();
	const bytes = new Uint8Array([1]).buffer;

	const badRefuse = makeRealm();
	badRefuse.realm.client.browserRefuses = () => {
		throw new Error('boom');
	};
	let got = 'unset';
	responseParser(badRefuse.realm)(
		bytes,
		'text/xml',
		null,
		false,
		true,
		(d) => (got = d),
	);
	assert.equal(got, null);

	const badCtor = makeRealm();
	badCtor.realm.RealmXHR = class {
		constructor() {
			throw new Error('no xhr');
		}
	};
	got = 'unset';
	responseParser(badCtor.realm)(
		bytes,
		'text/xml',
		null,
		false,
		true,
		(d) => (got = d),
	);
	assert.equal(got, null);

	const badOpen = makeRealm();
	badOpen.realm.realmOpen = () => {
		throw new Error('bad open');
	};
	got = 'unset';
	responseParser(badOpen.realm)(
		bytes,
		'text/xml',
		null,
		false,
		true,
		(d) => (got = d),
	);
	assert.equal(got, null);
});
