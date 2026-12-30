import assert from 'node:assert/strict';
import crypto from 'node:crypto';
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

test('cspJudge evaluates inlineAllowed, hostsApply, codeAllows, hashMatches, and integrityMatches', async () => {
	const j = await load('src/cspJudge.ts');
	const self = new URL('https://a.test/page');
	const code = 'alert(1)';
	const sha = crypto.createHash('sha256').update(code).digest('base64');

	assert.equal(j.inlineAllowed(["'unsafe-inline'"], 'script-src'), true);
	assert.equal(
		j.inlineAllowed(["'unsafe-inline'", "'nonce-abc'"], 'script-src'),
		false,
	);
	assert.equal(
		j.inlineAllowed(["'unsafe-inline'", "'strict-dynamic'"], 'script-src-elem'),
		false,
	);
	assert.equal(
		j.inlineAllowed(["'unsafe-inline'", "'strict-dynamic'"], 'style-src-elem'),
		true,
	);
	assert.equal(j.hostsApply(["'self'", 'https://cdn.test']), true);
	assert.equal(j.hostsApply(["'strict-dynamic'"]), false);

	assert.equal(j.codeAllows(["'unsafe-eval'"], 'script-src'), true);
	assert.equal(
		j.codeAllows(["'wasm-unsafe-eval'"], 'script-src', { wasm: true }),
		true,
	);
	assert.equal(
		j.codeAllows(["'wasm-unsafe-eval'"], 'script-src', { wasm: false }),
		false,
	);
	assert.equal(
		j.codeAllows(["'strict-dynamic'"], 'script-src-elem', { parser: false }),
		true,
	);
	assert.equal(
		j.codeAllows(["'strict-dynamic'"], 'script-src-elem', {
			parser: true,
			nonce: 'n1',
		}),
		false,
	);
	assert.equal(
		j.codeAllows(["'strict-dynamic'", "'nonce-n1'"], 'script-src-elem', {
			parser: true,
			nonce: 'n1',
		}),
		true,
	);
	assert.equal(
		j.codeAllows([`'sha256-${sha}'`], 'script-src-elem', { text: code }),
		true,
	);
	assert.equal(
		j.codeAllows([`'sha256-${sha}'`], 'script-src-attr', { text: code }),
		false,
	);
	assert.equal(
		j.codeAllows(["'unsafe-hashes'", `'sha256-${sha}'`], 'script-src-attr', {
			text: code,
		}),
		true,
	);
	assert.equal(
		j.codeAllows([`'sha256-${sha}'`], 'script-src-elem', {
			url: new URL('https://cdn.test/a.js'),
			integrity: `sha256-${sha}`,
			self,
		}),
		true,
	);
	assert.equal(j.hashMatches([`'sha256-${sha}'`], code), true);
	assert.equal(j.integrityMatches([`'sha256-${sha}'`], `sha256-${sha}`), true);
});

test('mixedContentNotices maps destinations and formats all notice kinds', async () => {
	const { typeName, noticeText } = await load('src/mixedContentNotices.ts');
	assert.equal(typeName('audioworklet'), 'script');
	assert.equal(typeName('style'), 'stylesheet');
	assert.equal(typeName('audio'), 'audio file');
	assert.equal(typeName('unknown'), 'resource');

	const page = 'https://a.test/';
	assert.equal(
		noticeText(
			{ kind: 'blocked', destination: 'script', url: 'http://b.test/a.js' },
			page,
		).level,
		'error',
	);
	assert.equal(
		noticeText({ kind: 'upgraded', url: 'http://b.test/a.png' }, page).level,
		'warn',
	);
	assert.ok(
		noticeText(
			{ kind: 'not-upgraded-ip', url: 'http://1.2.3.4/a.png' },
			page,
		).text.includes('IP address'),
	);
	assert.ok(
		noticeText(
			{ kind: 'not-upgraded-local', url: 'http://localhost/a.png' },
			page,
		).text.includes('local network'),
	);
	assert.ok(
		noticeText(
			{ kind: 'should-also', destination: 'video', url: 'http://b.test/v.mp4' },
			page,
		).text.includes('video'),
	);
	assert.ok(
		noticeText(
			{ kind: 'form', url: 'http://b.test/submit' },
			page,
		).text.includes('form'),
	);
	assert.equal(
		noticeText({ kind: 'websocket', url: 'ws://b.test/' }, page).level,
		'error',
	);
});

test('helperNames resolves expressions, markers, minting, and validation', async () => {
	const hn = await load('src/helperNames.ts');
	assert.equal(hn.accessExpression('$s$j'), '0..$s$j');
	assert.equal(hn.workletAccessExpression('$s$j'), '$s$j()');
	assert.equal(hn.attributeMarker('$s$j'), 's_o:');
	assert.notEqual(hn.attributeMarker('$a$b'), 's_o:');
	assert.equal(hn.helperNames({ names: { client: '$X$' } }).client, '$X$');

	const minted = hn.mintClientName(['$taken']);
	assert.match(minted, /^\$[A-Za-z0-9_]{16}$/);

	hn.validateNames(undefined);
	assert.throws(() => hn.validateNames({ bogus: 'x' }), TypeError);
	assert.throws(() => hn.validateNames({ access: 'window' }), TypeError);
	assert.throws(() => hn.validateNames({ access: '1bad' }), TypeError);
	assert.throws(
		() => hn.validateNames({ access: '$dup', client: '$dup' }),
		TypeError,
	);
	assert.throws(
		() => hn.validateNames({ access: '$existing' }, ['$existing']),
		TypeError,
	);
});

test('ownIterable steps native arrays, strings, maps, and sets without relying on mutated iterators', async () => {
	const { ownIterable, ownItems, isArray } = await load('src/ownIterable.ts');
	assert.equal(isArray([1, 2]), true);
	assert.equal(isArray('x'), false);

	const copy = ownIterable([1, 2, 3], 1);
	assert.deepEqual(copy, [1, 2, 3]);
	const map = new Map([
		['a', 1],
		['b', 2],
	]);
	const pairs = [];
	for (const [k, v] of ownIterable(map, 2)) pairs.push([k, v]);
	assert.deepEqual(pairs, [
		['a', 1],
		['b', 2],
	]);
	assert.deepEqual([...ownIterable(new Set([4, 5]))], [4, 5]);
	assert.deepEqual([...ownItems('x', 'y')], ['x', 'y']);
	const custom = {
		[Symbol.iterator]: () => ({ next: () => ({ done: true }) }),
	};
	assert.equal(ownIterable(custom), custom);
});

test('prewrite extracts inline/handler sources, packs styles, and serves PrewrittenTable lookups', async () => {
	const pw = await load('src/prewrite.ts');
	assert.equal(pw.hasBase('<head><base href="https://b.test/"></head>'), true);
	assert.equal(pw.hasBase('<head><title>x</title></head>'), false);

	const markup =
		'<script>const a=1;</script><script type="application/json">{"x":1}</script><script type="module">export const b=2;</script><style>.x{color:red}</style><button onclick="go(1)">Go</button><!-- <button onclick="skip()"> -->';
	const inline = pw.inlineSources(markup);
	assert.equal(inline.scripts.length, 2);
	assert.equal(inline.scripts[0][0], 'c');
	assert.equal(inline.scripts[1][0], 'm');
	assert.equal(inline.styles.length, 1);

	const handlers = pw.handlerSources(markup);
	assert.equal(handlers.length, 1);
	assert.equal(handlers[0][0], 'go(1)');

	const bigCss = `${'.a{color:red}\n'.repeat(1500)}`;
	assert.deepEqual(pw.packStyle(bigCss, bigCss), [[0, bigCss.length]]);
	assert.equal(pw.unpackStyle(bigCss, [[0, bigCss.length]]), bigCss);

	const [kind, src, sStart, sEnd] = inline.scripts[0];
	const pre = pw.scriptPreamble(src);
	const output = `${pre}const a=1;`;
	const packed = pw.packRewrite(kind, src, output, '$s$j');
	const table = new pw.PrewrittenTable(
		{
			url: 'https://a.test/',
			scripts: [[kind, sStart, sEnd, ...packed, '', [0, 0]]],
			styles: [[inline.styles[0][1], inline.styles[0][2], '.x{color:blue}']],
			handlers: [
				[
					handlers[0][1],
					handlers[0][2],
					`${pw.handlerPreamble('$s$j', 'k')}go(1)`,
					'',
					[['onclick', 0, 1]],
				],
			],
		},
		markup,
		'$s$j',
	);
	assert.equal(table.script(false, src, false), output);
	assert.equal(table.script(false, src, true), 'const a=1;');
	assert.equal(table.style('.x{color:red}'), '.x{color:blue}');
	assert.equal(table.styleSource('.x{color:blue}'), '.x{color:red}');
	const h = table.handler('onclick', 'go(1)', true);
	assert.ok(h && h[0].includes('go(1)'));
	assert.deepEqual(h[2], [0, 1]);
});
