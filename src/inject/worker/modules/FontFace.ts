import { rewriteCSSValueURLs } from '../../../cssURLs';
import Module from '../../Module';
import ProxyModule from '../../modules/Proxy';
import type WorkerClient from '../Client';

const ROUTE_URL = /url\("(\/[^"\\]*(?:\\.[^"\\]*)*)"\)/g;

/**
 * Rewrites CSS url() sources passed to `new FontFace(...)` in workers
 * (OffscreenCanvas / WebGL render workers like Shell Shockers' loadFonts),
 * qualifying root-relative routes with the proxy origin in blob:/data: workers
 * that have no path base.
 */
export default class WorkerFontFaceModule extends Module<WorkerClient> {
	apply() {
		const client = this.client;
		const global = client.global;
		if (typeof global.FontFace !== 'function') return;
		const proxyModule = client.getModule(ProxyModule)!;
		const origin = global.location ? client.originOf(global.location) : '';
		const needsOrigin =
			origin &&
			(global.location?.protocol === 'blob:' ||
				global.location?.protocol === 'data:');
		global.FontFace = proxyModule.wrapFunction(
			global.FontFace,
			(target, that, args, newTarget) => {
				if (!newTarget)
					throw new TypeError(
						"Failed to construct 'FontFace': Please use the 'new' operator, this DOM object constructor cannot be called as a function.",
					);
				if (typeof args[1] === 'string') {
					let src = rewriteCSSValueURLs(args[1], client.url);
					if (needsOrigin) src = src.replace(ROUTE_URL, `url("${origin}$1")`);
					args[1] = src;
				}
				return Reflect.construct(target, args, newTarget);
			},
			true,
		) as typeof FontFace;
	}
}
