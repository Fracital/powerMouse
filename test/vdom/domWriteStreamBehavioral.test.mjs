import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWriteStream() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as WriteStream, writeStream } from './src/inject/dom/WriteStream.ts';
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
				name: 'write-stream-stubs',
				setup(build) {
					build.onResolve({ filter: /ownCollections$/ }, () => ({
						path: 'ownCollections',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /cloneNode$/ }, () => ({
						path: 'cloneNode',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /writeTokenizer$/ }, () => ({
						path: 'writeTokenizer',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						if (args.path === 'ownCollections') {
							return {
								loader: 'js',
								contents: `export class LazyWeakMap extends WeakMap {}`,
							};
						}
						if (args.path === 'cloneNode') {
							return {
								loader: 'js',
								contents: `
									export function parseHTMLContainer(markup) {
										// Minimal HTML parser for test strings: elements, text, and sentinel comments.
										const root = { childNodes: [], get lastChild() { return this.childNodes.at(-1) ?? null; } };
										const stack = [root];
										const re = /<!--([\\s\\S]*?)-->|<\\/([a-z0-9-]+)>|<([a-z0-9-]+)([^>]*)>|([^<]+)/gi;
										let m;
										while ((m = re.exec(markup))) {
											const parent = stack.at(-1);
											if (m[1] !== undefined) {
												parent.childNodes.push({ nodeType: 8, nodeValue: m[1] });
											} else if (m[2] !== undefined) {
												const name = m[2].toLowerCase();
												for (let i = stack.length - 1; i > 0; i--) {
													if (stack[i].localName === name) {
														stack.length = i;
														break;
													}
												}
											} else if (m[3] !== undefined) {
												const el = {
													nodeType: 1,
													localName: m[3].toLowerCase(),
													attrs: m[4] || '',
													childNodes: [],
													get lastChild() { return this.childNodes.at(-1) ?? null; },
												};
												parent.childNodes.push(el);
												stack.push(el);
											} else if (m[5] !== undefined) {
												parent.childNodes.push({ nodeType: 3, nodeValue: m[5] });
											}
										}
										return root;
									}
									export function inertDocumentOf() {
										return {
											createElement() {
												return {
													childNodes: [],
													append(...nodes) { this.childNodes.push(...nodes); },
												};
											},
										};
									}
									export default function cloneRawNode(nodes) {
										return nodes;
									}
									export function releaseMarkup() {}
								`,
							};
						}
						if (args.path === 'writeTokenizer') {
							return {
								loader: 'js',
								contents: `
									export function completeLength(text) {
										const lt = text.lastIndexOf('<');
										if (lt !== -1 && text.indexOf('>', lt) === -1) return lt;
										return text.length;
									}
								`,
							};
						}
						return { loader: 'js', contents: '' };
					});
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

function serializeNode(node) {
	if (node.nodeType === 8) return `<!--${node.nodeValue}-->`;
	if (node.nodeType === 3) return node.nodeValue;
	const inner = node.childNodes.map(serializeNode).join('');
	return `<${node.localName}${node.attrs}>${inner}</${node.localName}>`;
}

function makeClient() {
	const doc = {
		currentScript: null,
		createElement() {
			return {
				childNodes: [],
				append(...nodes) {
					this.childNodes.push(...nodes);
				},
			};
		},
	};
	return {
		doc,
		client: {
			global: { document: doc },
			writing: false,
			copyingMarkup: false,
			rewriteInlineScripts() {},
			innerHTMLOf(el) {
				return el.childNodes.flat().map(serializeNode).join('');
			},
		},
	};
}

test('WriteStream: holds incomplete tags, reopens open elements, and flushes via take()', async () => {
	const { writeStream } = await loadWriteStream();
	const { client, doc } = makeClient();
	const ws = writeStream(client);

	assert.equal(ws.write(doc, '<div>'), '<div>');
	assert.equal(ws.write(doc, 'hello<sp'), 'hello');
	assert.equal(
		ws.write(doc, 'an>world</span></div>'),
		'<span>world</span></div>',
	);
	assert.equal(client.writing, false);
	assert.equal(client.copyingMarkup, false);

	// Incomplete tail flushed by take() and cleared by reset()
	assert.equal(ws.write(doc, '<unfin'), '');
	assert.equal(ws.take(doc), '<unfin');
	assert.equal(ws.take(doc), '');
});

test('WriteStream: fresh document prelude handles chunked <head> and flushes on close()', async () => {
	const { writeStream } = await loadWriteStream();
	const { client, doc } = makeClient();
	const ws = writeStream(client);

	const out = ws.write(
		doc,
		'<!doctype html><html lang="en"><head><title>Hi</title></head><body id="b"><p>ok</p>',
		true,
	);
	assert.equal(
		out,
		'<!doctype html><html lang="en"><head><title>Hi</title></head><body id="b"><p>ok</p>',
	);

	// Chunked <head> holds chunks until </head> and <body> arrive
	ws.reset(doc);
	assert.equal(ws.write(doc, '<!doctype html><head><title>A', true), '');
	assert.equal(ws.write(doc, '</title>'), '');
	assert.equal(ws.write(doc, '</head>'), '');
	const flushed = ws.write(doc, '<body class="x">hi');
	assert.equal(
		flushed,
		'<!doctype html><head><title>A</title></head><body class="x">hi',
	);

	// Unclosed chunked <head> flushed by take()
	ws.reset(doc);
	assert.equal(ws.write(doc, '<!doctype html><head><meta>', true), '');
	assert.equal(ws.take(doc), '<!doctype html><head><meta>');
});

test('WriteStream: switching currentScript resets ancestor stack', async () => {
	const { writeStream } = await loadWriteStream();
	const { client } = makeClient();
	const ws = writeStream(client);

	const body = { localName: 'body', parentElement: null };
	const wrap = { localName: 'section', parentElement: body };
	const script1 = { parentElement: wrap };
	const script2 = { parentElement: body };

	const doc = { currentScript: script1 };
	assert.equal(ws.write(doc, '</span>'), '');

	// Switching to script2 drops script1's ancestor stack
	doc.currentScript = script2;
	assert.equal(ws.write(doc, '<b>ok</b>'), '<b>ok</b>');
});
