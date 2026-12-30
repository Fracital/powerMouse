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

test('sites caches siteFacts answers, counts known vs asked, and rejects invalid facts', async () => {
	const { learnSites, knownSite, siteAnswers } = await load(
		'src/inject/sites.ts',
	);
	assert.equal(learnSites(['']), false);
	assert.equal(knownSite('', 0), null);

	// host: 'www.example.com' -> labels: www.example.com, example.com, com
	const facts = [
		'www.example.com',
		4,
		15,
		12,
		15,
		4,
		15,
		12,
		15,
		-1,
		-1,
		12,
		15,
	];
	assert.equal(learnSites(facts), true);
	const beforeKnown = siteAnswers.known;
	assert.equal(knownSite('www.example.com', 0), 'example.com');
	assert.equal(knownSite('www.example.com', 1), 'com');
	assert.equal(knownSite('com', 0), null);
	assert.equal(siteAnswers.known, beforeKnown + 3);

	const beforeAsked = siteAnswers.asked;
	assert.equal(knownSite('unknown.test', 0), undefined);
	assert.equal(siteAnswers.asked, beforeAsked + 1);
});

test('cacheCalls handles addAll success/failure and caches.match across named and scoped caches', async () => {
	const { cacheCalls } = await load('src/inject/cacheCalls.ts');
	const store = new Map();
	const makeCache = (name) => {
		if (!store.has(name)) store.set(name, new Map());
		const entries = store.get(name);
		return {
			async match(req) {
				return entries.get(req.url);
			},
		};
	};
	const ctx = cacheCalls({
		global: {
			fetch: async (req) =>
				req.url.endsWith('/ok')
					? new Response('body-ok', { status: 200 })
					: new Response('nope', { status: 404 }),
		},
		asRequest: (input) =>
			input instanceof Request ? input : new Request(String(input)),
		put(req, res) {
			this.entries.set(req.url, res);
		},
		keys: async () => [...store.keys()],
		open: async (name) => makeCache(name),
		has: async (name) => store.has(name),
		client: { nativeKey: 'p1' },
		scoped: (name, key) => `${name}@${key}`,
	});

	const c1 = { entries: new Map() };
	store.set('c1@p1', c1.entries);
	store.set(
		'c1@other',
		new Map([['https://a.test/other', new Response('no')]]),
	);
	await ctx.addAll(c1, ['https://a.test/ok']);
	assert.equal(c1.entries.has('https://a.test/ok'), true);

	await assert.rejects(
		() => ctx.addAll(c1, ['https://a.test/fail']),
		/Request failed/,
	);

	const hit = await ctx.match({}, ['https://a.test/ok']);
	assert.equal(await hit.text(), 'body-ok');
	assert.equal(await ctx.match({}, ['https://a.test/other']), undefined);
	assert.equal(
		await ctx.match({}, ['https://a.test/ok', { cacheName: 'missing' }]),
		undefined,
	);
});

test('errorMessages formats messageOf, read, call, construct, iterate, and coerce paths', async () => {
	const { default: ErrorMessages, messageOf } = await load(
		'src/inject/errorMessages.ts',
	);
	assert.equal(messageOf(new Error('boom')), 'boom');
	assert.equal(messageOf('plain'), 'plain');

	const em = new ErrorMessages({ global: { TypeError } });
	const readErr = em.read(null, 'foo');
	assert.ok(readErr instanceof TypeError);
	assert.ok(readErr.message.includes('foo'));

	assert.equal(
		em.call((x) => x + 1, null, [2], 'f(2)'),
		3,
	);
	assert.equal(
		em.callValue((x) => x * 2, [3], 'f(3)'),
		6,
	);
	assert.equal(em.construct(Date, [0], 'new Date(0)').getTime(), 0);
	assert.throws(() => em.construct(() => {}, [], 'new f()'), TypeError);
	assert.deepEqual(em.iterate([1, 2], 'of', 'x'), [1, 2]);
	assert.deepEqual(em.coerce({ a: 1 }, '{a} = x'), { a: 1 });
});
