import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const DEV_JS_SRC = readFileSync(path.resolve('demo/public/pm/dev.js'), 'utf8');

function setupDev() {
	const sockets = [];
	const reloads = [];
	let framesReloaded = 0;
	const links = [];
	const bodyChildren = [];
	const timers = [];

	class FakeWebSocket {
		constructor(url) {
			this.url = url;
			this.listeners = new Map();
			sockets.push(this);
		}
		addEventListener(type, fn) {
			if (!this.listeners.has(type)) this.listeners.set(type, []);
			this.listeners.get(type).push(fn);
		}
		emit(type, event = {}) {
			for (const fn of this.listeners.get(type) ?? []) fn(event);
		}
	}

	function makeLink(href) {
		const link = {
			href,
			removed: false,
			afterNode: null,
			listeners: new Map(),
			addEventListener(type, fn) {
				if (!link.listeners.has(type)) link.listeners.set(type, []);
				link.listeners.get(type).push(fn);
			},
			emit(type) {
				for (const fn of link.listeners.get(type) ?? []) fn();
			},
			cloneNode() {
				return makeLink(link.href);
			},
			after(node) {
				link.afterNode = node;
			},
			remove() {
				link.removed = true;
			},
		};
		return link;
	}

	const link = makeLink('http://localhost:8080/pm/app.css');
	links.push(link);

	const windowObj = {
		STOMP_CONFIG: { startedAt: 100 },
		__stompDev: {
			reloadFrames() {
				framesReloaded++;
				return 2;
			},
		},
	};
	const documentObj = {
		querySelectorAll(sel) {
			return sel === 'link[rel=stylesheet]' ? links : [];
		},
		createElement(tag) {
			return {
				tagName: tag.toUpperCase(),
				id: '',
				title: '',
				style: {},
				textContent: '',
				removed: false,
				remove() {
					this.removed = true;
					const idx = bodyChildren.indexOf(this);
					if (idx >= 0) bodyChildren.splice(idx, 1);
				},
			};
		},
		body: {
			append(node) {
				bodyChildren.push(node);
			},
		},
	};
	const locationObj = {
		protocol: 'http:',
		host: 'localhost:8080',
		reload() {
			reloads.push(true);
		},
	};

	const sandbox = {
		window: windowObj,
		document: documentObj,
		location: locationObj,
		navigator: {},
		WebSocket: FakeWebSocket,
		URL,
		Date,
		Math,
		console: { info() {} },
		setTimeout(fn, ms) {
			timers.push({ fn, ms });
			return timers.length;
		},
	};
	vm.runInNewContext(DEV_JS_SRC, sandbox, {
		filename: 'demo/public/pm/dev.js',
	});

	return {
		state: windowObj.__stompDev.state,
		sockets,
		reloads,
		bodyChildren,
		timers,
		link,
		getFramesReloaded: () => framesReloaded,
	};
}

test('demo/public/pm/dev.js connects, swaps CSS, manages error overlay, and reloads frames on inject rebuild', () => {
	const env = setupDev();
	assert.equal(env.sockets.length, 1);
	assert.equal(env.sockets[0].url, 'ws://localhost:8080/__dev');

	const sock = env.sockets[0];
	sock.emit('open');
	assert.equal(env.state.connected, true);

	// Same startedAt does not reload.
	sock.emit('message', {
		data: JSON.stringify({ type: 'hello', startedAt: 100 }),
	});
	assert.equal(env.reloads.length, 0);

	// Leftover editor/map files are ignored.
	sock.emit('message', {
		data: JSON.stringify({ type: 'static', path: '/pm/app.css.map' }),
	});
	assert.equal(env.link.afterNode, null);

	// Stylesheet swaps in place and removes old link on load.
	sock.emit('message', {
		data: JSON.stringify({ type: 'static', path: '/pm/app.css' }),
	});
	assert.ok(env.link.afterNode);
	assert.ok(env.link.afterNode.href.includes('dev='));
	env.link.afterNode.emit('load');
	assert.equal(env.link.removed, true);

	// Build error creates #devOverlay; clean rebuild removes it and reloads frames.
	sock.emit('message', {
		data: JSON.stringify({
			type: 'dist',
			outputs: ['dist/injectDocument.js', 'dist/injectDocument.js.map'],
			errors: true,
			messages: ['SyntaxError: oops'],
		}),
	});
	assert.equal(env.bodyChildren.length, 1);
	assert.equal(env.bodyChildren[0].id, 'devOverlay');
	assert.ok(env.bodyChildren[0].textContent.includes('SyntaxError: oops'));

	sock.emit('message', {
		data: JSON.stringify({
			type: 'dist',
			outputs: ['dist/injectDocument.js'],
			errors: false,
		}),
	});
	assert.equal(env.bodyChildren.length, 0);
	assert.equal(env.timers.length, 1);
	env.timers.shift().fn();
	assert.equal(env.getFramesReloaded(), 1);
	assert.equal(env.reloads.length, 0);
});

test('demo/public/pm/dev.js defers reload while disconnected and reloads on reconnect or server restart', () => {
	const env = setupDev();
	const sock = env.sockets[0];
	sock.emit('open');

	// Disconnect triggers backoff timer and increments attempts.
	sock.emit('close');
	assert.equal(env.state.connected, false);
	assert.equal(env.state.attempts, 1);
	assert.equal(env.timers.length, 1);

	// Static non-CSS change while offline defers reload until reconnect.
	sock.emit('message', {
		data: JSON.stringify({ type: 'static', path: '/pm/main.js' }),
	});
	assert.equal(env.reloads.length, 0);
	assert.equal(env.state.pendingReload, '/pm/main.js changed');

	// Reconnect flushes pendingReload and calls location.reload().
	env.timers.shift().fn();
	assert.equal(env.sockets.length, 2);
	env.sockets[1].emit('open');
	assert.equal(env.reloads.length, 1);
});
