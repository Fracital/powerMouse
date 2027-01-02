// What an extension's context tells Chrome's error console (the extensions
// page's Errors view, docs/extensions.md "Errors"): its uncaught errors and
// unhandled rejections, its listeners' errors, and its console.error and
// console.warn calls (console.error only in a service worker, as Chrome's
// worker console reports no warning), each with its stack. Sent to the
// worker only while it collects them (developer mode on and Collect errors
// on for the extension): the registry flips that over the bus.
import type { ReportedError } from '../types';
import type { Context } from './context';
import { natives } from './natives';
import { methodLike } from './present';

type Frame = ReportedError['stackTrace'][number];

const ignore = () => {};

function safeString(value: unknown): string {
	try {
		return String(value);
	} catch {
		return '';
	}
}

/** V8's stack lines: `at fn (url:line:col)` or `at url:line:col` */
const STACK_LINE = /^\s*at (?:(.*?) \()?(.+?):(\d+):(\d+)\)?$/;

/** the runtime's own frames (its bundle) are no part of the extension's stack */
const OWN =
	/\/(extensionsRuntime|injectDocument(Full)?|injectWorker(Full)?)\.js/;

function framesOf(stack: unknown): Frame[] {
	if (typeof stack !== 'string') return [];
	const frames: Frame[] = [];
	const len = stack.length;
	let start = 0;
	while (start <= len) {
		const nl = stack.indexOf('\n', start);
		const end = nl === -1 ? len : nl;
		if (end - start >= 6) {
			const line = stack.slice(start, end);
			if (line.indexOf('at ') !== -1) {
				const found = STACK_LINE.exec(line);
				if (found) {
					const url = found[2];
					if (!OWN.test(url)) {
						frames.push({
							url,
							lineNumber: Number(found[3]),
							columnNumber: Number(found[4]),
							functionName: found[1] ?? '',
						});
					}
				}
			}
		}
		if (nl === -1) break;
		start = nl + 1;
	}
	return frames;
}

/** an error's text as the console prints it (`Error: boom`) */
function described(error: unknown): string {
	if (error !== null && typeof error === 'object') {
		try {
			const { name, message } = error as { name?: unknown; message?: unknown };
			if (typeof message === 'string')
				return `${typeof name === 'string' && name ? name : 'Error'}: ${message}`;
		} catch (thrown) {
			// a revoked proxy, a throwing getter: as a string then
		}
	}
	try {
		return String(error);
	} catch (thrown) {
		return 'Error';
	}
}

/** console arguments as one line, as Chrome's console message reads them */
function line(args: unknown[]): string {
	let out = '';
	for (let i = 0; i < args.length; i++) {
		if (i > 0) out += ' ';
		const arg = args[i];
		if (typeof arg === 'string') {
			out += arg;
		} else if (arg instanceof Error) {
			out += described(arg);
		} else if (arg !== null && typeof arg === 'object') {
			try {
				const json = natives.JSON.stringify(arg);
				out += json !== undefined ? json : safeString(arg);
			} catch {
				out += safeString(arg);
			}
		} else {
			out += safeString(arg);
		}
	}
	return out;
}

export interface ErrorConsole {
	/** an error a listener of the extension's threw */
	listener(error: unknown): void;
	/** an uncaught error, from where the context runs code (an isolated world's scripts) */
	uncaught(error: unknown): void;
}

/**
 * Report the context's errors while the extension's errors are collected;
 * `win` is the window whose errors are the context's (an extension page's
 * own, none for a content context, whose page's errors are the page's)
 */
export function errorConsole(
	ctx: Context,
	options: {
		win: (Window & typeof globalThis) | null;
		/** the console whose error and warn calls are the context's */
		console: Console | null;
		contextUrl: () => string;
		serviceWorker?: boolean;
		/**
		 * the context is no page of a tab (a background, a service worker's
		 * stand-in, an offscreen document): its errors reach no web page's
		 * console, as in Chrome, where only its own DevTools see them
		 */
		hidden?: () => boolean;
	},
): ErrorConsole {
	let collecting = ctx.ext.collect === true;
	ctx.on('collect', (message) => {
		collecting = message.on === true;
	});
	const send = (
		message: string,
		severity: 'warn' | 'error',
		stackTrace: Frame[],
	) => {
		if (!collecting) return;
		const reported: ReportedError = {
			message,
			severity,
			stackTrace,
			contextUrl: options.contextUrl(),
		};
		if (options.serviceWorker) reported.isServiceWorker = true;
		ctx.worker('errors', 'report', reported).catch(ignore);
	};
	const here = () => framesOf(new Error().stack);
	const safeFrames = (error: unknown): Frame[] => {
		if (error === null || typeof error !== 'object') return [];
		try {
			return framesOf((error as { stack?: unknown }).stack);
		} catch {
			return [];
		}
	};
	const uncaught = (error: unknown, prefix = 'Uncaught') => {
		if (!collecting) return;
		send(
			`${prefix} ${described(error)}`,
			'error',
			error !== null && typeof error === 'object' ? safeFrames(error) : here(),
		);
	};
	const win = options.win;
	if (win) {
		win.addEventListener('error', (event: ErrorEvent) => {
			if (!(event instanceof win.ErrorEvent)) return;
			if (options.hidden?.()) event.preventDefault();
			if (!collecting) return;
			const frames = safeFrames(event.error);
			send(
				event.message || `Uncaught ${described(event.error)}`,
				'error',
				frames.length
					? frames
					: event.filename
						? [
								{
									url: event.filename,
									lineNumber: event.lineno,
									columnNumber: event.colno,
									functionName: '',
								},
							]
						: [],
			);
		});
		win.addEventListener('unhandledrejection', (event) => {
			if (options.hidden?.()) event.preventDefault();
			uncaught(event.reason, 'Uncaught (in promise)');
		});
	}
	const target = options.console;
	if (target) {
		const wrap = (name: 'error' | 'warn') => {
			const original = target[name];
			if (typeof original !== 'function') return;
			// (shown as the native: present.ts methodLike)
			const wrapped = methodLike({ name, length: 0 }, function (args) {
				if (collecting) send(line(args), name, here());
				return natives.Reflect.apply(original, this, args);
			});
			try {
				target[name] = wrapped;
			} catch (error) {
				// a read-only console member
			}
		};
		wrap('error');
		// (a service worker's console.warn reaches no error console in Chrome)
		if (!options.serviceWorker) wrap('warn');
	}
	return {
		listener: (error) => {
			if (!collecting) return;
			send(
				`Error in event handler: ${described(error)}`,
				'error',
				error !== null && typeof error === 'object'
					? safeFrames(error)
					: here(),
			);
		},
		uncaught: (error) => uncaught(error),
	};
}
