import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-loadgrants-navhints-entry.mjs`;
const bundle = `${outDir}server-loadgrants-navhints.mjs`;

writeFileSync(
	entry,
	`export { servedLoadClient, openLoadChannel, tellLoadClient, takeLoadGrant, loadGrantStats } from ${JSON.stringify(`${root}src/server/loadGrants.ts`)};
export { recordNavigationHint, peekNavigationHint, takeNavigationHint, awaitNavigationHint, noteHostNavigation, recordNavigationChain, navigationChain, recordNavigationInitiator, takeNavigationInitiator } from ${JSON.stringify(`${root}src/server/navigationHints.ts`)};
`,
);

await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundle,
	logLevel: 'silent',
});

const {
	servedLoadClient,
	openLoadChannel,
	tellLoadClient,
	takeLoadGrant,
	loadGrantStats,
	recordNavigationHint,
	peekNavigationHint,
	takeNavigationHint,
	awaitNavigationHint,
	noteHostNavigation,
	recordNavigationChain,
	navigationChain,
	recordNavigationInitiator,
	takeNavigationInitiator,
} = await import(pathToFileURL(bundle).href);

test('loadGrants opens served channel, grants announced loads once, and blocks replays/mismatches', async () => {
	const ch = new MessageChannel();
	const acks = [];
	ch.port2.onmessage = (ev) => acks.push(ev.data);

	servedLoadClient('client-a');
	assert.equal(openLoadChannel('client-a', ch.port1), true);
	// Duplicate channel rejected
	const dup = new MessageChannel();
	assert.equal(openLoadChannel('client-a', dup.port1), false);
	dup.port2.close();

	assert.equal(tellLoadClient('client-a', { ping: 1 }), true);
	assert.equal(tellLoadClient('missing', { ping: 1 }), false);

	const token = 'AbCdEfGhIjKlMnOpQrSt_-';
	ch.port2.postMessage({
		token,
		url: 'https://cdn.example/img.png#frag',
		load: 'image',
	});
	// Wait for the message to arrive and match the grant
	const granted = await takeLoadGrant(
		token,
		'client-a',
		'https://cdn.example/img.png#other',
	);
	assert.equal(granted, 'image');
	// Replay rejected immediately
	assert.equal(
		await takeLoadGrant(token, 'client-a', 'https://cdn.example/img.png'),
		null,
	);

	// Wrong URL consumes and rejects
	const token2 = '1234567890123456789012';
	ch.port2.postMessage({
		token: token2,
		url: 'https://cdn.example/a.png',
		load: 'image',
	});
	assert.equal(
		await takeLoadGrant(token2, 'client-a', 'https://cdn.example/b.png'),
		null,
	);

	assert.ok(loadGrantStats().channels >= 1);
	ch.port2.postMessage(null);
	await new Promise((resolve) => setTimeout(resolve, 10));
	ch.port2.close();
});

test('navigationHints supports peek/take, await race, host shortcut, chain merging, and initiators', async () => {
	const hint = {
		origin: 'https://a.example',
		activated: true,
		directory: '/stomp/1/',
		nested: false,
		own: true,
	};
	recordNavigationHint('https://b.example/p#1', hint);
	assert.equal(
		peekNavigationHint('https://b.example/p#2')?.origin,
		'https://a.example',
	);
	assert.equal(takeNavigationHint('https://b.example/p')?.activated, true);
	assert.equal(takeNavigationHint('https://b.example/p'), null);

	// Host navigation short-circuits awaitNavigationHint immediately
	noteHostNavigation('https://host-nav.example/#x');
	assert.equal(
		await awaitNavigationHint('https://host-nav.example/', 500),
		null,
	);

	// Racing awaitNavigationHint resolves when hint arrives
	const pending = awaitNavigationHint('https://race.example/', 500);
	recordNavigationHint('https://race.example/#h', hint);
	assert.equal((await pending)?.origin, 'https://a.example');

	// Chain merges distinct directives and overrides matching ones
	recordNavigationChain(
		'https://chain.example/#a',
		[['form-action', "'self'"]],
		['https://top.example'],
		'c1',
		false,
		'default-src *',
	);
	recordNavigationChain(
		'https://chain.example/#b',
		[
			['frame-src', 'https://ok.example'],
			['form-action', "'none'"],
		],
		undefined,
		'c2',
		true,
	);
	const chain = navigationChain('https://chain.example/');
	assert.equal(chain?.policies.length, 2);
	assert.equal(chain?.required, 'default-src *');
	const formPolicy = chain?.policies.find((p) => p.policy[0] === 'form-action');
	assert.equal(formPolicy?.policy[1], "'none'");
	assert.equal(formPolicy?.client, 'c2');

	// Initiator is single-use and fragment-insensitive
	recordNavigationInitiator('https://init.example/#1', {
		referrer: 'https://ref.example/',
		policy: 'strict-origin',
		origin: 'https://ref.example',
		activated: false,
	});
	assert.equal(
		takeNavigationInitiator('https://init.example/#2')?.policy,
		'strict-origin',
	);
	assert.equal(takeNavigationInitiator('https://init.example/'), null);
});
