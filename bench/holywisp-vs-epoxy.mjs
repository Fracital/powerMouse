#!/usr/bin/env node
// Paired, rotated head-to-head benchmark in headless Chromium comparing
// built-in HolyWispTransport (dist/holywisp.mjs, pure JS, zero WASM) vs
// EpoxyTransport (@mercuryworkshop/epoxy-transport) against a real local
// holyWisp server.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { holyWisp } from 'holywisp';
import { launch } from '../test/lib.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const holywispJs = readFileSync(join(root, 'dist/holywisp.mjs'));
const epoxyDir = dirname(
	fileURLToPath(import.meta.resolve('@mercuryworkshop/epoxy-transport')),
);

const PAYLOAD_4M = Buffer.alloc(4 * 1024 * 1024, 0x5a);
const SMALL_BODY = Buffer.from('ok-small-payload-1234567890');

const upstream = createServer((req, res) => {
	const path = new URL(req.url, 'http://127.0.0.1').pathname;
	if (path === '/4m') {
		res.writeHead(200, {
			'content-type': 'application/octet-stream',
			'content-length': String(PAYLOAD_4M.length),
		});
		res.end(PAYLOAD_4M);
		return;
	}
	res.writeHead(200, {
		'content-type': 'text/plain',
		'content-length': String(SMALL_BODY.length),
	});
	res.end(SMALL_BODY);
});
await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
const upstreamPort = upstream.address().port;

const wisp = new holyWisp({
	port: 0,
	allowDirectIP: true,
	allowLoopbackIPs: true,
	allowPrivateIPs: true,
	transparentDomains: ['127.0.0.1'],
	floodProtection: { enabled: false },
	logLevel: 'error',
});
await wisp.start(1);

const host = createServer((req, res) => {
	const path = new URL(req.url, 'http://127.0.0.1').pathname;
	if (path === '/holywisp.mjs') {
		res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
		res.end(holywispJs);
		return;
	}
	if (path.startsWith('/epoxy/')) {
		const file = join(epoxyDir, path.slice('/epoxy/'.length));
		const type = file.endsWith('.wasm')
			? 'application/wasm'
			: 'text/javascript; charset=utf-8';
		res.writeHead(200, { 'content-type': type });
		res.end(readFileSync(file));
		return;
	}
	res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
	res.end('<!doctype html><html><body>bench</body></html>');
});
host.on('upgrade', (req, socket, head) => {
	if (req.url?.startsWith('/wisp/')) wisp.route(req, socket, head);
	else socket.destroy();
});
await new Promise((r) => host.listen(0, '127.0.0.1', r));
const hostPort = host.address().port;
const hostUrl = `http://127.0.0.1:${hostPort}/`;
const wispUrl = `ws://127.0.0.1:${hostPort}/wisp/`;

const browser = await launch();

async function runOne(kind) {
	const page = await browser.newPage();
	await page.goto(hostUrl);
	const result = await page.evaluate(
		async ({ kind, wispUrl, upstreamPort }) => {
			const t0 = performance.now();
			const modUrl = kind === 'epoxy' ? '/epoxy/index.mjs' : '/holywisp.mjs';
			const { default: Transport } = await import(modUrl);
			const opts =
				kind === 'holywisp-0xe5'
					? {
							wisp: wispUrl,
							transparentDomains: ['127.0.0.1'],
							streamCreditWindow: 2 * 1024 * 1024,
						}
					: kind === 'holywisp-tcp'
						? {
								wisp: wispUrl,
								transparentDomains: [],
								streamCreditWindow: 2 * 1024 * 1024,
							}
						: { wisp: wispUrl };
			const t = new Transport(opts);
			await t.init();
			const bootMs = performance.now() - t0;

			// 50 sequential small GETs
			const seqStart = performance.now();
			for (let i = 0; i < 50; i++) {
				const r = await t.request(
					new URL(`http://127.0.0.1:${upstreamPort}/s?i=${i}`),
					'GET',
					null,
					[],
					undefined,
				);
				await new Response(r.body).arrayBuffer();
			}
			const seqMs = performance.now() - seqStart;

			// 32 concurrent GET burst
			const burstStart = performance.now();
			await Promise.all(
				Array.from({ length: 32 }, async (_, i) => {
					const r = await t.request(
						new URL(`http://127.0.0.1:${upstreamPort}/b?i=${i}`),
						'GET',
						null,
						[],
						undefined,
					);
					await new Response(r.body).arrayBuffer();
				}),
			);
			const burstMs = performance.now() - burstStart;

			// 4 MiB streaming download
			const dlStart = performance.now();
			const dl = await t.request(
				new URL(`http://127.0.0.1:${upstreamPort}/4m`),
				'GET',
				null,
				[],
				undefined,
			);
			const buf = await new Response(dl.body).arrayBuffer();
			const dlMs = performance.now() - dlStart;
			const mibPerSec = buf.byteLength / (1024 * 1024) / (dlMs / 1000);

			return {
				kind,
				bootMs: +bootMs.toFixed(2),
				seq50Ms: +seqMs.toFixed(2),
				seqRps: +(50 / (seqMs / 1000)).toFixed(1),
				burst32Ms: +burstMs.toFixed(2),
				dl4mMs: +dlMs.toFixed(2),
				dlMiBs: +mibPerSec.toFixed(1),
			};
		},
		{ kind, wispUrl, upstreamPort },
	);
	await page.close();
	return result;
}

try {
	const rounds = [
		['holywisp-0xe5', 'holywisp-tcp', 'epoxy'],
		['epoxy', 'holywisp-0xe5', 'holywisp-tcp'],
		['holywisp-tcp', 'epoxy', 'holywisp-0xe5'],
	];
	const samples = { 'holywisp-0xe5': [], 'holywisp-tcp': [], epoxy: [] };
	for (const pair of rounds) {
		for (const kind of pair) {
			samples[kind].push(await runOne(kind));
		}
	}
	const median = (arr, key) => {
		const s = arr.map((x) => x[key]).sort((a, b) => a - b);
		return s[Math.floor(s.length / 2)];
	};
	const summary = ['holywisp-0xe5', 'holywisp-tcp', 'epoxy'].map((kind) => ({
		transport: kind,
		bootMs: median(samples[kind], 'bootMs'),
		seq50Ms: median(samples[kind], 'seq50Ms'),
		seqRps: median(samples[kind], 'seqRps'),
		burst32Ms: median(samples[kind], 'burst32Ms'),
		dl4mMs: median(samples[kind], 'dl4mMs'),
		dlMiBs: median(samples[kind], 'dlMiBs'),
	}));
	console.table(summary);
} finally {
	await browser.close();
	host.close();
	upstream.close();
	await wisp.stop();
}
