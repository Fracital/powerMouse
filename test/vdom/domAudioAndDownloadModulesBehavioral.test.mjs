import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as AudioModule } from './src/inject/dom/modules/Audio.ts';
				export { default as DownloadModule } from './src/inject/dom/modules/Download.ts';
				export { saved } from './src/inject/dom/deferred';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		plugins: [
			{
				name: 'audio-download-stubs',
				setup(build) {
					const stubs = [
						[/inject\/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/Client$/, 'Client'],
						[/deferred$/, 'deferred'],
						[/heldClicks$/, 'heldClicks'],
						[/links$/, 'links'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							Client: `
								export const openListeners = [];
								export default class DocumentClient {}
								export function addDocumentOpenListener(_g, fn) { openListeners.push(fn); }
							`,
							deferred: `
								export const saved = [];
								export function deferred(name) {
									if (name === 'saveDownload') {
										return async (_client, url, named) => {
											saved.push({ href: url.href, named });
										};
									}
									throw new Error('unexpected deferred: ' + name);
								}
							`,
							heldClicks: `
								export function heldClicks() {
									const set = new WeakSet();
									return {
										held: (ev) => set.has(ev),
										hold: (ev, fn) => { set.add(ev); fn(); },
									};
								}
							`,
							links: `
								export function clickedLink(_g, ev, attr) {
									return ev._link && ev._link.getAttribute(attr) !== null ? ev._link : null;
								}
							`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
					});
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('AudioModule routes constructor src through HTMLMediaElement.prototype.src setter and preserves constructor', async () => {
	const { AudioModule } = await loadModules();

	const srcWrites = [];
	class FakeHTMLMediaElement {
		get src() {
			return this._src ?? '';
		}
		set src(v) {
			srcWrites.push(v);
			this._src = v;
		}
	}
	class FakeHTMLAudioElement extends FakeHTMLMediaElement {}
	function FakeAudio() {
		return Object.create(FakeHTMLAudioElement.prototype);
	}
	const proxyModule = {
		wrapFunction: (native, wrap, isCtor) =>
			isCtor
				? new Proxy(native, {
						construct: (t, args, newTarget) =>
							wrap(t, undefined, args, newTarget),
					})
				: native,
	};
	const global = {
		HTMLMediaElement: FakeHTMLMediaElement,
		HTMLAudioElement: FakeHTMLAudioElement,
		Audio: FakeAudio,
	};
	new AudioModule({ global, getModule: () => proxyModule }).apply();

	const a1 = new global.Audio();
	assert.equal(srcWrites.length, 0);
	const a2 = new global.Audio('https://a.example/song.mp3');
	assert.deepEqual(srcWrites, ['https://a.example/song.mp3']);
	assert.equal(a2.src, 'https://a.example/song.mp3');
	assert.equal(a1.constructor, FakeHTMLAudioElement);
});

test('DownloadModule holds same-origin http(s) download clicks and ignores cross-origin or non-primary clicks', async () => {
	const { DownloadModule, saved } = await loadModules();
	saved.length = 0;

	const listeners = [];
	const global = {
		addEventListener: (type, fn, capture) => {
			if (type === 'click' && capture) listeners.push(fn);
		},
	};
	const client = {
		global,
		baseHref: 'https://a.example/dir/page',
		url: { url: new URL('https://a.example/dir/page') },
	};
	new DownloadModule(client).apply();
	assert.equal(listeners.length, 1);
	const onClick = listeners[0];

	const makeLink = (attrs) => ({ getAttribute: (n) => attrs[n] ?? null });

	// Default prevented or non-left click ignored
	onClick({
		defaultPrevented: true,
		button: 0,
		_link: makeLink({ href: '/file.txt', download: 'f.txt' }),
	});
	onClick({
		defaultPrevented: false,
		button: 1,
		_link: makeLink({ href: '/file.txt', download: 'f.txt' }),
	});
	// Cross-origin ignored
	onClick({
		defaultPrevented: false,
		button: 0,
		_link: makeLink({
			href: 'https://other.example/file.txt',
			download: 'f.txt',
		}),
	});
	// data: URL ignored
	onClick({
		defaultPrevented: false,
		button: 0,
		_link: makeLink({ href: 'data:text/plain,hi', download: 'f.txt' }),
	});
	assert.equal(saved.length, 0);

	// Same-origin download invokes saveDownload with trimmed filename
	onClick({
		defaultPrevented: false,
		button: 0,
		_link: makeLink({ href: 'report.pdf', download: '  my-report.pdf  ' }),
	});
	await Promise.resolve();
	assert.deepEqual(saved, [
		{ href: 'https://a.example/dir/report.pdf', named: 'my-report.pdf' },
	]);
});
