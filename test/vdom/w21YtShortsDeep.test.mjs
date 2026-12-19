import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tmpDir;
let ViewportHost;
let MUTATION_OP;

before(async () => {
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'w21-yt-shorts-deep-'));
	const outHost = path.join(tmpDir, 'viewportHost.mjs');
	const outProto = path.join(tmpDir, 'mutationProto.mjs');

	await Promise.all([
		esbuild.build({
			entryPoints: ['src/vdom/ViewportHost.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outHost,
		}),
		esbuild.build({
			entryPoints: ['src/vdom/MutationRing.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outProto,
		}),
	]);

	({ ViewportHost } = await import(pathToFileURL(outHost).href));
	({ MUTATION_OP } = await import(pathToFileURL(outProto).href));
});

after(async () => {
	if (tmpDir) {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

function createMockStyle() {
	const props = new Map();
	const priorities = new Map();
	return {
		setProperty(name, value, priority) {
			const k = String(name).toLowerCase();
			if (value === '' || value === null || value === undefined) {
				props.delete(k);
				priorities.delete(k);
				return;
			}
			props.set(k, String(value));
			if (priority) priorities.set(k, String(priority));
			else priorities.delete(k);
		},
		removeProperty(name) {
			const k = String(name).toLowerCase();
			const prev = props.get(k) ?? '';
			props.delete(k);
			priorities.delete(k);
			return prev;
		},
		getPropertyValue(name) {
			return props.get(String(name).toLowerCase()) ?? '';
		},
		getPropertyPriority(name) {
			return priorities.get(String(name).toLowerCase()) ?? '';
		},
		get cssText() {
			return [...props.entries()]
				.map(([k, v]) => {
					const p = priorities.get(k);
					return `${k}: ${v}${p ? ` !${p}` : ''};`;
				})
				.join(' ');
		},
		set cssText(val) {
			props.clear();
			priorities.clear();
			for (const part of String(val ?? '').split(';')) {
				const idx = part.indexOf(':');
				if (idx <= 0) continue;
				const k = part.slice(0, idx).trim().toLowerCase();
				let v = part.slice(idx + 1).trim();
				let prio = '';
				if (/\s*!important$/i.test(v)) {
					prio = 'important';
					v = v.replace(/\s*!important$/i, '').trim();
				}
				if (k && v) {
					props.set(k, v);
					if (prio) priorities.set(k, prio);
				}
			}
		},
	};
}

function createMockNode(tagName, nodeType = 1) {
	const attrs = new Map();
	const children = [];
	const style = createMockStyle();
	const rect = { x: 0, y: 0, left: 0, top: 0, width: 0, height: 0 };
	const node = {
		nodeType,
		tagName: tagName.toUpperCase(),
		nodeName: tagName.toUpperCase(),
		localName: tagName.toLowerCase(),
		parentNode: null,
		childNodes: children,
		style,
		classList: {
			add() {},
			remove() {},
			contains() {
				return false;
			},
			toggle() {
				return false;
			},
		},
		paused: true,
		ended: false,
		readyState: 0,
		currentTime: 0,
		duration: NaN,
		videoWidth: 0,
		videoHeight: 0,
		offsetTop: 0,
		offsetLeft: 0,
		offsetParent: null,
		scrollTop: 0,
		scrollLeft: 0,
		get scrollWidth() {
			return rect.width;
		},
		get scrollHeight() {
			return rect.height;
		},
		get clientWidth() {
			return rect.width;
		},
		get clientHeight() {
			return rect.height;
		},
		_setRect(w, h, x = 0, y = 0) {
			rect.width = w;
			rect.height = h;
			rect.x = x;
			rect.left = x;
			rect.y = y;
			rect.top = y;
		},
		getBoundingClientRect() {
			return {
				...rect,
				right: rect.x + rect.width,
				bottom: rect.y + rect.height,
			};
		},
		setAttribute(name, value) {
			const k = String(name).toLowerCase();
			const v = String(value);
			attrs.set(k, v);
			if (k === 'style') style.cssText = v;
		},
		getAttribute(name) {
			const k = String(name).toLowerCase();
			if (k === 'style') return style.cssText || null;
			return attrs.has(k) ? attrs.get(k) : null;
		},
		removeAttribute(name) {
			const k = String(name).toLowerCase();
			attrs.delete(k);
			if (k === 'style') style.cssText = '';
		},
		hasAttribute(name) {
			return attrs.has(String(name).toLowerCase());
		},
		appendChild(child) {
			if (child.parentNode) child.parentNode.removeChild(child);
			child.parentNode = node;
			children.push(child);
			return child;
		},
		insertBefore(child, ref) {
			if (child.parentNode) child.parentNode.removeChild(child);
			child.parentNode = node;
			if (!ref) {
				children.push(child);
				return child;
			}
			const idx = children.indexOf(ref);
			if (idx >= 0) children.splice(idx, 0, child);
			else children.push(child);
			return child;
		},
		removeChild(child) {
			const idx = children.indexOf(child);
			if (idx >= 0) children.splice(idx, 1);
			child.parentNode = null;
			return child;
		},
		contains(other) {
			let cur = other;
			while (cur) {
				if (cur === node) return true;
				cur = cur.parentNode;
			}
			return false;
		},
		addEventListener() {},
		removeEventListener() {},
		dispatchEvent() {
			return true;
		},
		play() {
			node.paused = false;
			return Promise.resolve();
		},
		pause() {
			node.paused = true;
		},
		load() {},
		attachShadow() {
			const sr = createMockNode('#shadow-root', 11);
			sr.host = node;
			sr.adoptedStyleSheets = [];
			node.shadowRoot = sr;
			return sr;
		},
		querySelector() {
			return null;
		},
		querySelectorAll() {
			return [];
		},
	};
	return node;
}

function createMockEnv() {
	const root = createMockNode('div');
	root._setRect(1280, 800, 0, 0);
	const doc = {
		nodeType: 9,
		documentElement: createMockNode('html'),
		head: createMockNode('head'),
		body: createMockNode('body'),
		createElement(tag) {
			return createMockNode(tag);
		},
		createElementNS(_ns, tag) {
			return createMockNode(tag);
		},
		createTextNode(text) {
			const n = createMockNode('#text', 3);
			n.textContent = text;
			return n;
		},
		createComment(text) {
			const n = createMockNode('#comment', 8);
			n.textContent = text;
			return n;
		},
		createDocumentFragment() {
			return createMockNode('#fragment', 11);
		},
		addEventListener() {},
		removeEventListener() {},
		adoptedStyleSheets: [],
	};
	root.ownerDocument = doc;
	return { root, doc };
}

test('ViewportHost applies inline video sizing styles via SET_STYLE', () => {
	const { root, doc } = createMockEnv();
	const host = new ViewportHost(root, {
		instanceId: 'yt-shorts-test-1',
		hostDocument: doc,
		namespaceCustomProps: false,
	});
	try {
		for (const cmd of [
			{ op: MUTATION_OP.CREATE_EL, nodeId: 10, tagName: 'div' },
			{
				op: MUTATION_OP.SET_ATTR,
				nodeId: 10,
				name: 'id',
				value: 'shorts-player',
			},
			{ op: MUTATION_OP.CREATE_EL, nodeId: 11, tagName: 'div' },
			{
				op: MUTATION_OP.SET_ATTR,
				nodeId: 11,
				name: 'class',
				value: 'html5-video-container',
			},
			{ op: MUTATION_OP.CREATE_EL, nodeId: 12, tagName: 'video' },
			{
				op: MUTATION_OP.SET_ATTR,
				nodeId: 12,
				name: 'class',
				value: 'video-stream html5-main-video',
			},
			{ op: MUTATION_OP.APPEND, parentId: 10, childId: 11 },
			{ op: MUTATION_OP.APPEND, parentId: 11, childId: 12 },
			{ op: MUTATION_OP.SET_STYLE, nodeId: 12, name: 'width', value: '396px' },
			{ op: MUTATION_OP.SET_STYLE, nodeId: 12, name: 'height', value: '704px' },
			{ op: MUTATION_OP.SET_STYLE, nodeId: 12, name: 'left', value: '0px' },
			{ op: MUTATION_OP.SET_STYLE, nodeId: 12, name: 'top', value: '-704px' },
		]) {
			host.applyCommand(cmd);
		}
		const videoNode = host.getNode(12);
		assert.ok(videoNode, 'video node should exist');
		assert.equal(videoNode.style.getPropertyValue('width'), '396px');
		assert.equal(videoNode.style.getPropertyValue('height'), '704px');
		assert.equal(videoNode.style.getPropertyValue('left'), '0px');
		assert.equal(videoNode.style.getPropertyValue('top'), '-704px');
	} finally {
		host.dispose();
	}
});

test('ViewportHost syncDirtyLayouts prioritizes #shorts-player ancestor dimensions without SAB', () => {
	const { root, doc } = createMockEnv();
	const synced = [];
	const host = new ViewportHost(root, {
		instanceId: 'yt-shorts-test-2',
		hostDocument: doc,
		onLayoutSync(entries) {
			synced.push(...entries);
		},
	});
	try {
		for (const cmd of [
			{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'body' },
			{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
			{ op: MUTATION_OP.CREATE_EL, nodeId: 10, tagName: 'div' },
			{
				op: MUTATION_OP.SET_ATTR,
				nodeId: 10,
				name: 'id',
				value: 'shorts-player',
			},
			{ op: MUTATION_OP.APPEND, parentId: 1, childId: 10 },
			{ op: MUTATION_OP.CREATE_EL, nodeId: 11, tagName: 'div' },
			{
				op: MUTATION_OP.SET_ATTR,
				nodeId: 11,
				name: 'class',
				value: 'html5-video-container',
			},
			{ op: MUTATION_OP.APPEND, parentId: 10, childId: 11 },
			{ op: MUTATION_OP.CREATE_EL, nodeId: 12, tagName: 'video' },
			{ op: MUTATION_OP.APPEND, parentId: 11, childId: 12 },
		]) {
			host.applyCommand(cmd);
		}
		const shortsPlayer = host.getNode(10);
		const container = host.getNode(11);
		const video = host.getNode(12);
		shortsPlayer._setRect(341.44, 607, 325, 113);
		container._setRect(341.44, 0, 325, 113);
		video._setRect(341.44, 0, 325, 113);

		// Simulate non-COI environment (no geometryCache / SAB)
		host.geometryCache = null;
		host.layoutSyncRanThisFrame = false;
		host.dirtyLayoutNodeIds.add(12);
		host.syncDirtyLayouts();

		const playerMetric = synced.find((e) => e.nodeId === 10);
		assert.ok(playerMetric, 'onLayoutSync should include #shorts-player');
		assert.equal(playerMetric.width, 341.44);
		assert.equal(playerMetric.height, 607);
	} finally {
		host.dispose();
	}
});

test('main.js onUrlChange settles goingTo and updates tab/omnibox URL when URL_CHANGE arrives', async () => {
	const mainPath = path.resolve('demo/public/pm/main.js');
	const src = await fs.readFile(mainPath, 'utf8');
	assert.match(src, /onUrlChange:\s*\(url,\s*meta\)\s*=>/);
	assert.match(src, /tab\.reported\s*=\s*currentUrl;/);
	assert.match(src, /settleGoing\(tab,\s*currentUrl\);/);
	assert.match(src, /if\s*\(!tab\.goingTo\)\s*tab\.url\s*=\s*currentUrl;/);
	assert.match(src, /if\s*\(tab\s*===\s*activeTab\)\s*syncOmnibox\(\);/);
});
