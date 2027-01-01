import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-proxy-chooser-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export {
						parseProxyConfig,
						parseWireGuardConfig,
					} from './src/transport/proxyTunnel.ts';
					export {
						IDENTITY_CLOSED,
						IDENTITY_GONE,
					} from './src/transport/messages.ts';
					export { drawAccountChooser } from './src/controller/accountChooser.ts';
				`,
				resolveDir: process.cwd(),
				loader: 'ts',
			},
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outFile,
			logLevel: 'silent',
		});
		const mod = await import(pathToFileURL(outFile).href);
		return { mod, dir };
	} catch (error) {
		fs.rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

function makeFakeKey() {
	return Buffer.alloc(32, 7).toString('base64');
}

function makeFakePeerKey() {
	return Buffer.alloc(32, 9).toString('base64');
}

function installFakeDom() {
	const listeners = new Map();
	const add = (type, fn) => {
		const list = listeners.get(type) ?? [];
		list.push(fn);
		listeners.set(type, list);
	};
	const remove = (type, fn) => {
		const list = listeners.get(type);
		if (!list) return;
		const idx = list.indexOf(fn);
		if (idx >= 0) list.splice(idx, 1);
	};
	const dispatch = (type, event = {}) => {
		const list = [...(listeners.get(type) ?? [])];
		for (const fn of list) fn(event);
	};

	const makeEl = (tag) => {
		const elListeners = new Map();
		const el = {
			tagName: tag.toUpperCase(),
			className: '',
			textContent: '',
			type: '',
			href: '',
			target: '',
			rel: '',
			style: {},
			dataset: {},
			attrs: {},
			children: [],
			removed: false,
			shadowRoot: null,
			append(...nodes) {
				this.children.push(...nodes);
			},
			setAttribute(k, v) {
				this.attrs[k] = v;
			},
			addEventListener(type, fn) {
				const list = elListeners.get(type) ?? [];
				list.push(fn);
				elListeners.set(type, list);
			},
			click() {
				for (const fn of elListeners.get('click') ?? []) fn({});
			},
			remove() {
				this.removed = true;
			},
			attachShadow(init) {
				const root = makeEl('#shadow');
				root.mode = init.mode;
				el.shadowRoot = root;
				return root;
			},
		};
		return el;
	};

	const body = makeEl('body');
	const saved = {
		document: globalThis.document,
		innerWidth: globalThis.innerWidth,
		addEventListener: globalThis.addEventListener,
		removeEventListener: globalThis.removeEventListener,
	};
	globalThis.document = {
		body,
		documentElement: makeEl('html'),
		createElement: makeEl,
	};
	globalThis.innerWidth = 1024;
	globalThis.addEventListener = add;
	globalThis.removeEventListener = remove;
	return {
		body,
		dispatch,
		restore() {
			globalThis.document = saved.document;
			globalThis.innerWidth = saved.innerWidth;
			globalThis.addEventListener = saved.addEventListener;
			globalThis.removeEventListener = saved.removeEventListener;
		},
	};
}

function makeFakePort() {
	const listeners = new Map();
	return {
		closed: false,
		started: false,
		addEventListener(type, fn) {
			const list = listeners.get(type) ?? [];
			list.push(fn);
			listeners.set(type, list);
		},
		removeEventListener(type, fn) {
			const list = listeners.get(type);
			if (!list) return;
			const idx = list.indexOf(fn);
			if (idx >= 0) list.splice(idx, 1);
		},
		start() {
			this.started = true;
		},
		close() {
			this.closed = true;
		},
		emit(type) {
			for (const fn of [...(listeners.get(type) ?? [])]) fn({});
		},
	};
}

test('proxyTunnel parseProxyConfig and parseWireGuardConfig normalize and validate inputs', async () => {
	const { mod, dir } = await loadModules();
	try {
		assert.deepEqual(mod.parseProxyConfig('socks5h://u%201:p%401@[::1]/'), {
			type: 'socks5',
			host: '::1',
			port: 1080,
			username: 'u 1',
			password: 'p@1',
		});
		assert.deepEqual(mod.parseProxyConfig('socks4a://proxy.example:1081'), {
			type: 'socks4a',
			host: 'proxy.example',
			port: 1081,
		});
		assert.deepEqual(mod.parseProxyConfig('http://proxy.example'), {
			type: 'http',
			host: 'proxy.example',
			port: 8080,
		});
		assert.deepEqual(mod.parseProxyConfig('https://proxy.example'), {
			type: 'https',
			host: 'proxy.example',
			port: 443,
		});
		assert.throws(
			() =>
				mod.parseProxyConfig({ type: 'socks5', host: '[127.0.0.1]', port: 0 }),
			/Invalid proxy port/,
		);
		assert.deepEqual(
			mod.parseProxyConfig({
				type: 'socks5',
				host: '[127.0.0.1]',
				port: undefined,
			}),
			{ type: 'socks5', host: '127.0.0.1', port: 1080 },
		);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('proxyTunnel parseWireGuardConfig parses wg-quick INI and rejects invalid configs', async () => {
	const { mod, dir } = await loadModules();
	try {
		const priv = makeFakeKey();
		const pub = makeFakePeerKey();
		const ini = [
			'[Interface] # local',
			`PrivateKey = ${priv} ; inline comment`,
			'Address = 10.66.66.2/32, fd00::2/128',
			'DNS = 1.1.1.1, 8.8.8.8',
			'MTU = 1360',
			'',
			'[Peer]',
			`PublicKey = ${pub}`,
			'Endpoint = vpn.example:51820',
			'PersistentKeepalive = 25',
		].join('\r\n');
		assert.deepEqual(mod.parseWireGuardConfig(ini), {
			type: 'wireguard',
			privateKey: priv,
			peerPublicKey: pub,
			endpoint: 'vpn.example:51820',
			address: '10.66.66.2/32',
			dns: '1.1.1.1',
			mtu: 1360,
			keepalive: 25,
		});

		const fromUrl = mod.parseProxyConfig(
			`wireguard://[::1]:51821/?privateKey=${encodeURIComponent(priv)}&publicKey=${encodeURIComponent(pub)}&address=10.0.0.3/32`,
		);
		assert.equal(fromUrl.type, 'wireguard');
		assert.equal(fromUrl.endpoint, '[::1]:51821');
		assert.equal(fromUrl.address, '10.0.0.3/32');

		assert.throws(
			() => mod.parseProxyConfig('ftp://proxy.example:21'),
			/Unsupported proxy scheme/,
		);
		assert.throws(
			() =>
				mod.parseWireGuardConfig(
					`[Interface]\nPrivateKey = short\n[Peer]\nPublicKey = ${pub}\nEndpoint = a:1`,
				),
			/privateKey must be 32-byte base64/,
		);
		assert.throws(
			() =>
				mod.parseWireGuardConfig(
					`[Interface]\nPrivateKey = ${priv}\nAddress = 10.0.0.2/32\n[Peer]\nPublicKey = ${pub}\nEndpoint = no-port`,
				),
			/endpoint must be host:port/,
		);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('accountChooser selects account, sanitizes disclosure links, and handles close/escape/gone', async () => {
	const { mod, dir } = await loadModules();
	const env = installFakeDom();
	try {
		const request = {
			site: 'app.example',
			idp: 'idp.example',
			accounts: [
				{
					name: 'Ada',
					email: 'ada@example',
					signUp: true,
					privacyPolicy: 'https://app.example/privacy',
					termsOfService: 'javascript:alert(1)',
				},
				{
					name: '',
					email: 'grace@example',
					signUp: false,
				},
			],
		};

		const port1 = makeFakePort();
		const frame = {
			isConnected: true,
			getBoundingClientRect: () => ({ right: 900, top: 20 }),
		};
		const pickPromise = mod.drawAccountChooser(frame, request, port1);
		assert.equal(env.body.children.length, 1);
		const host1 = env.body.children[0];
		assert.equal(host1.shadowRoot.mode, 'closed');
		const card1 = host1.shadowRoot.children[1];
		assert.equal(card1.style.top, '28px');
		assert.equal(card1.style.right, '132px');
		assert.equal(
			card1.attrs['aria-label'],
			'Sign in to app.example with idp.example',
		);
		const note = card1.children[3];
		const links = note.children.filter(
			(c) => typeof c === 'object' && c.tagName === 'A',
		);
		assert.equal(links.length, 1);
		assert.equal(links[0].href, 'https://app.example/privacy');
		card1.children[2].click();
		assert.equal(await pickPromise, 1);
		assert.equal(host1.removed, true);
		assert.equal(port1.closed, true);

		const port2 = makeFakePort();
		const escPromise = mod.drawAccountChooser(null, request, port2);
		env.dispatch('keydown', { key: 'Escape' });
		assert.equal(await escPromise, mod.IDENTITY_CLOSED);
		assert.equal(port2.closed, true);

		const port3 = makeFakePort();
		const gonePromise = mod.drawAccountChooser(null, request, port3);
		port3.emit('message');
		assert.equal(await gonePromise, mod.IDENTITY_GONE);
		assert.equal(port3.closed, true);

		const port4 = makeFakePort();
		const closePromise = mod.drawAccountChooser(null, request, port4);
		const host4 = env.body.children[env.body.children.length - 1];
		const closeBtn = host4.shadowRoot.children[1].children[0].children[1];
		closeBtn.click();
		assert.equal(await closePromise, mod.IDENTITY_CLOSED);
		assert.equal(port4.closed, true);
	} finally {
		env.restore();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
