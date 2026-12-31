import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-ctrl-chooser-msgs-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outChooser = join(outDir, 'accountChooser.mjs');
	const outMsgs = join(outDir, 'messages.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/controller/accountChooser.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outChooser,
		}),
		esbuild.build({
			entryPoints: ['src/controller/messages.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outMsgs,
		}),
	]);
	const [chooser, msgs] = await Promise.all([
		import(pathToFileURL(outChooser).href),
		import(pathToFileURL(outMsgs).href),
	]);
	return {
		chooser,
		msgs,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

function installFakeDOM() {
	const prevDoc = globalThis.document;
	const prevAdd = globalThis.addEventListener;
	const prevRem = globalThis.removeEventListener;
	const prevInnerW = globalThis.innerWidth;
	const windowListeners = new Map();

	class FakeElement {
		constructor(tag) {
			this.tagName = tag.toUpperCase();
			this.className = '';
			this.textContent = '';
			this.type = '';
			this.href = '';
			this.target = '';
			this.rel = '';
			this.style = {};
			this.dataset = {};
			this.attributes = new Map();
			this.children = [];
			this.listeners = new Map();
			this.shadow = null;
			this.removed = false;
		}
		attachShadow() {
			this.shadow = new FakeElement('#shadow-root');
			return this.shadow;
		}
		setAttribute(k, v) {
			this.attributes.set(k, v);
		}
		append(...nodes) {
			this.children.push(...nodes);
		}
		addEventListener(type, fn) {
			const list = this.listeners.get(type) ?? [];
			list.push(fn);
			this.listeners.set(type, list);
		}
		click() {
			for (const fn of this.listeners.get('click') ?? []) fn({});
		}
		remove() {
			this.removed = true;
		}
		findAll(pred, out = []) {
			if (pred(this)) out.push(this);
			for (const c of this.children) {
				if (c instanceof FakeElement) c.findAll(pred, out);
			}
			return out;
		}
	}

	const body = new FakeElement('body');
	globalThis.document = {
		body,
		documentElement: body,
		createElement: (tag) => new FakeElement(tag),
	};
	globalThis.innerWidth = 1024;
	globalThis.addEventListener = (type, fn) => {
		const list = windowListeners.get(type) ?? [];
		list.push(fn);
		windowListeners.set(type, list);
	};
	globalThis.removeEventListener = (type, fn) => {
		const list = windowListeners.get(type);
		if (!list) return;
		windowListeners.set(
			type,
			list.filter((f) => f !== fn),
		);
	};

	return {
		body,
		dispatchKey(key) {
			for (const fn of [...(windowListeners.get('keydown') ?? [])]) {
				fn({ key });
			}
		},
		restore() {
			if (prevDoc === undefined) delete globalThis.document;
			else globalThis.document = prevDoc;
			if (prevAdd === undefined) delete globalThis.addEventListener;
			else globalThis.addEventListener = prevAdd;
			if (prevRem === undefined) delete globalThis.removeEventListener;
			else globalThis.removeEventListener = prevRem;
			if (prevInnerW === undefined) delete globalThis.innerWidth;
			else globalThis.innerWidth = prevInnerW;
		},
	};
}

test('controller accountChooser and messages behavioral', async () => {
	const { chooser, msgs, cleanup } = await loadModules();
	const dom = installFakeDOM();
	try {
		// messages constants
		assert.equal(msgs.REMOTE_RPC, 'stomp-remote');
		assert.equal(msgs.STORAGE_BLOCKED, 'StorageBlockedError');
		assert.equal(msgs.EMBEDDER_REFUSED, 'EmbedderRefusedError');
		assert.equal(msgs.CONTROLLER_FRAME_ERROR, 'ControllerFrameError');
		assert.equal(msgs.FRAME_HELLO, '$stomp$frameHello');
		assert.equal(msgs.FRAME_REFUSED, '$stomp$frameRefused');

		const req = {
			site: 'app.test',
			idp: 'idp.test',
			accounts: [
				{
					name: 'Alice',
					email: 'alice@idp.test',
					signUp: true,
					privacyPolicy: 'https://app.test/privacy',
					termsOfService: 'javascript:alert(1)',
				},
				{ name: '', email: 'bob@idp.test', signUp: false },
			],
		};

		// Pick second account by clicking its button; unsafe terms link dropped
		const c1 = new MessageChannel();
		const p1 = chooser.drawAccountChooser(null, req, c1.port1);
		const host1 = dom.body.children.at(-1);
		const links = host1.shadow.findAll((el) => el.tagName === 'A');
		assert.equal(links.length, 1);
		assert.equal(links[0].href, 'https://app.test/privacy');
		const buttons1 = host1.shadow.findAll(
			(el) => el.tagName === 'BUTTON' && el.className === 'a',
		);
		assert.equal(buttons1.length, 2);
		assert.equal(buttons1[0].dataset.state, 'sign-up');
		assert.equal(buttons1[1].dataset.state, 'sign-in');
		buttons1[1].click();
		assert.equal(await p1, 1);
		assert.equal(host1.removed, true);
		c1.port2.close();

		// Escape closes chooser with IDENTITY_CLOSED (-1)
		const c2 = new MessageChannel();
		const p2 = chooser.drawAccountChooser(null, req, c2.port1);
		dom.dispatchKey('Escape');
		assert.equal(await p2, -1);
		c2.port2.close();

		// Message on port resolves IDENTITY_GONE (-2)
		const c3 = new MessageChannel();
		const p3 = chooser.drawAccountChooser(null, req, c3.port1);
		c3.port2.postMessage('abort');
		assert.equal(await p3, -2);
		c3.port2.close();
	} finally {
		dom.restore();
		cleanup();
	}
});
