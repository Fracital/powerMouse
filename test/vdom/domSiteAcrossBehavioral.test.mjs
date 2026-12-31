import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleSiteAcross() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					targetAcross,
					navigateAcross,
					ancestorAcross,
					acceptAcross,
				} from './src/inject/dom/siteAcross.ts';
				export { __setSiteWindows } from './src/inject/dom/siteWindows';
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
				name: 'stub-siteacross-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/\.\.\/rewriteHTML$/ }, () => ({
						path: 'stub-rh',
						namespace: 'stub-rh',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-rh' }, () => ({
						contents: `export const routeHTML = (u) => 'routed:' + u;`,
						loader: 'js',
					}));
					build.onResolve({ filter: /^\.\.\/\.\.\/StompURL$/ }, () => ({
						path: 'stub-surl',
						namespace: 'stub-surl',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-surl' }, () => ({
						contents: `export default class StompURL { constructor(u) { this.href = u.href; } }`,
						loader: 'js',
					}));
					build.onResolve({ filter: /freshContext$/ }, () => ({
						path: 'stub-fc',
						namespace: 'stub-fc',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-fc' }, () => ({
						contents: `export const frameWindow = () => null;`,
						loader: 'js',
					}));
					build.onResolve({ filter: /siteWindows$/ }, () => ({
						path: 'stub-sw',
						namespace: 'stub-sw',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-sw' }, () => ({
						contents: `
							let _sw = {};
							export function __setSiteWindows(sw) { _sw = sw; }
							export function siteWindows() { return _sw; }
						`,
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

test('targetAcross returns foreign cross-slot ancestor and ignores same-origin or hub', async () => {
	const mod = await bundleSiteAcross();
	const hubWin = { tag: 'hub' };
	const topWin = new Proxy(
		{},
		{
			has() {
				throw new Error('SecurityError');
			},
		},
	);
	const sameWin = { __c: {} };
	const selfWin = { tag: 'self' };

	mod.__setSiteWindows({
		siteTop: () => topWin,
		isHub: (_g, w) => w === hubWin,
	});

	const client = {
		global: selfWin,
		parent: topWin,
		nested: true,
		sandboxFlags: null,
		sites: { hub: 'https://hub.test', token: 'tok-1' },
		names: { client: '__c', globalName: '$s$' },
	};

	assert.equal(mod.targetAcross(client, '_top'), topWin);
	assert.equal(mod.targetAcross(client, '_parent'), topWin);

	// Same-origin parent returns null
	client.parent = sameWin;
	assert.equal(mod.targetAcross(client, '_parent'), null);

	// Hub returns null
	client.parent = hubWin;
	assert.equal(mod.targetAcross(client, '_parent'), null);

	// Sandboxed or non-nested returns null
	client.parent = topWin;
	client.sandboxFlags = '';
	assert.equal(mod.targetAcross(client, '_top'), null);
	client.sandboxFlags = null;
	client.nested = false;
	assert.equal(mod.targetAcross(client, '_top'), null);
});

test('navigateAcross posts stompNavigate envelope with token and request', async () => {
	const { navigateAcross } = await bundleSiteAcross();
	const posted = [];
	const targetWin = {
		postMessage(msg, targetOrigin) {
			posted.push({ msg, targetOrigin });
		},
	};
	const client = {
		sites: { hub: 'https://hub.test', token: 'secret-tok' },
		names: { globalName: '$stomp$' },
	};
	const req = { kind: 'link', url: 'https://dest.test/' };
	navigateAcross(client, targetWin, req);
	assert.deepEqual(posted, [
		{
			msg: {
				$stomp$: 'stompNavigate',
				token: 'secret-tok',
				request: req,
			},
			targetOrigin: '*',
		},
	]);
});

test('ancestorAcross identifies top and intermediate foreign ancestors up to hub', async () => {
	const mod = await bundleSiteAcross();
	const hub = { tag: 'hub' };
	const top = { tag: 'top' };
	const mid = { tag: 'mid' };
	const self = { tag: 'self' };
	const stranger = { tag: 'stranger' };

	const parents = new Map([
		[self, mid],
		[mid, top],
		[top, hub],
	]);
	mod.__setSiteWindows({
		nativeParentOf: (w) => parents.get(w) ?? null,
		isHub: (_g, w) => w === hub,
		siteTop: () => top,
	});

	const client = {
		global: self,
		sites: { hub: 'https://hub.test', token: 't' },
		topOrigin: 'https://top.test',
		ancestorOrigins: () => ['https://mid.test', 'https://top.test'],
	};

	assert.deepEqual(mod.ancestorAcross(client, mid), {
		top: false,
		origin: 'https://mid.test',
	});
	assert.deepEqual(mod.ancestorAcross(client, top), {
		top: true,
		origin: 'https://top.test',
	});
	assert.equal(mod.ancestorAcross(client, hub), null);
	assert.equal(mod.ancestorAcross(client, stranger), null);
});

test('acceptAcross handles link navigation and filters untrusted form attributes', async () => {
	const { acceptAcross } = await bundleSiteAcross();
	const assigned = [];
	const submitted = [];
	const appended = [];

	class FakeFile {}
	const client = {
		navigationRoute: (url) => `nav:${url.href}`,
		global: {
			location: { href: 'https://page.test/' },
			File: FakeFile,
			document: {
				documentElement: {
					append(el) {
						appended.push(el);
					},
				},
				createElement(tag) {
					return {
						tag,
						_attrs: {},
						_children: [],
						setAttribute(k, v) {
							this._attrs[k] = v;
						},
						append(c) {
							this._children.push(c);
						},
						remove() {
							this._removed = true;
						},
					};
				},
			},
		},
	};

	const assign = (u) => assigned.push(u);
	const submit = function () {
		submitted.push(this);
	};

	// Link navigation routes http(s) and ignores javascript:
	acceptAcross(
		client,
		{ kind: 'link', url: 'https://dest.test/page' },
		{ assign, submit },
	);
	acceptAcross(
		client,
		{ kind: 'link', url: 'javascript:alert(1)' },
		{ assign, submit },
	);
	assert.deepEqual(assigned, ['nav:https://dest.test/page']);

	// Form keeps only method/enctype/accept-charset and drops onclick/target/style
	acceptAcross(
		client,
		{
			kind: 'form',
			action: 'https://dest.test/submit',
			attributes: [
				['method', 'post'],
				['onclick', 'evil()'],
				['target', '_top'],
				['enctype', 'multipart/form-data'],
			],
			entries: [['q', 'hello']],
		},
		{ assign, submit },
	);
	assert.equal(submitted.length, 1);
	assert.deepEqual(submitted[0]._attrs, {
		method: 'post',
		enctype: 'multipart/form-data',
		action: 'https://dest.test/submit',
	});
	assert.equal(submitted[0]._removed, true);
	assert.equal(submitted[0]._children.length, 1);
	assert.equal(submitted[0]._children[0].name, 'q');
	assert.equal(submitted[0]._children[0].value, 'hello');
});
