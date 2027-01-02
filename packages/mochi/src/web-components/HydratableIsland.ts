/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { hydrate, mount, unmount } from 'svelte';
import type { Component } from 'svelte';
import { parse as devalueParse } from 'devalue';
import { isDev, logger } from 'mochi-framework';
import './IslandFailure';
import { islandFailureStub } from './islandFailureStub';
import { observeVisible } from './sharedVisibilityObserver';
import { isLoadedCss, markLoadedCss } from './sharedCssTracker';
import { resolveIslandProps } from './resolveIslandProps';
import { resolveComponentUrl } from './resolveComponentUrl';

const componentRegistry: Record<string, Component> = {};

// Absent until the island settles, so CSS and tests can tell a pending island from a hydrated or failed one.
const STATE_ATTR = 'data-mochi-state';

export function registerComponent(name: string, component: Component) {
  componentRegistry[name] = component;
}

class HydratableIsland extends HTMLElement {
  _hydrated = false;
  // Bumped (as a plain field, cross-bundle like `_unmount`) by an enclosing server island when it
  // discards this subtree, so an in-flight hydration bails instead of mounting onto detached DOM.
  _generation = 0;
  _unmount: (() => void) | undefined;

  connectedCallback() {
    const name = this.getAttribute('component-name');
    const hydrateOn = this.getAttribute('hydrate-on');
    logger.log('connectedCallback', {
      name,
      hydrateOn,
      attributes: [...this.attributes].map((a) => a.name + '=' + a.value),
    });
    if (this._hydrated) {
      return;
    }
    if (hydrateOn === 'visible') {
      const optionsRaw = this.getAttribute('hydrate-options');
      const options = optionsRaw ? JSON.parse(optionsRaw) : {};
      // Observe firstElementChild because display:contents gives this element no layout box
      const target = this.firstElementChild || this;
      observeVisible(target, options.rootMargin || '0px', () => this._doHydrate());
    } else {
      // Eager islands: load component JS immediately, then hydrate
      this._doHydrate();
    }
  }

  async _doHydrate() {
    if (this._hydrated) {
      return;
    }
    this._hydrated = true;
    const name = this.getAttribute('component-name');
    try {
      await this._doHydrateInner(name);
    } catch (err) {
      // Defensive belt — `transformError` on `hydrate()` covers errors raised by the boundary; this catches throws from
      // the bundle import, CSS load, props parse, or `hydrate()` itself, all before the component took over the DOM, so
      // the server-rendered markup is intact and worth keeping next to the marker.
      const e = err instanceof Error ? err : new Error(String(err));
      logger.error(`Island "${name}" failed to hydrate:`, e);
      this.insertAdjacentHTML('beforeend', islandFailureStub(name ?? '', isDev ? e.message : undefined));
      this.setAttribute(STATE_ATTR, 'failed');
    }
  }

  async _doHydrateInner(name: string | null) {
    if (!name) {
      return;
    }
    const generation = this._generation;
    // Page islands carry a `props-ref` pointing at a `<script type="application/json">` block emitted just before them,
    // while the server-island also-hydrate path inlines `props=...` — hence the fallback when no ref is present.
    const propsRef = this.getAttribute('props-ref');
    let propsRaw: string | null;
    if (propsRef) {
      propsRaw = resolveIslandProps(this, propsRef);
    } else {
      propsRaw = this.getAttribute('props');
    }
    const componentUrl = this.getAttribute('component-url');
    const cssUrl = this.getAttribute('css-url');

    logger.log('_doHydrate', {
      name,
      hasComponent: !!componentRegistry[name],
      componentUrl,
      cssUrl,
      propsRaw,
    });

    // Load deferred CSS if present (lazy islands) — once per URL
    if (cssUrl && !isLoadedCss(cssUrl)) {
      markLoadedCss(cssUrl);
      await new Promise<void>((resolve, reject) => {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = cssUrl;
        link.onload = () => resolve();
        link.onerror = () => reject(new Error(`Failed to load CSS: ${cssUrl}`));
        document.head.appendChild(link);
      });
    }

    // Load the component's JS bundle (calls registerComponent on import)
    if (!componentRegistry[name] && componentUrl) {
      logger.log('Loading component', name, componentUrl);
      await import(resolveComponentUrl(componentUrl, document.baseURI));
    }

    // Everything past here is synchronous, so one check after the awaits covers the whole method.
    if (generation !== this._generation) {
      return;
    }

    const Component = componentRegistry[name];
    if (!Component) {
      return;
    }
    let props: Record<string, unknown>;
    try {
      props = propsRaw ? devalueParse(propsRaw) : {};
    } catch (err) {
      if (propsRaw && err instanceof SyntaxError) {
        const m = err.message.match(/position (\d+)/);
        const pos = m ? Number(m[1]) : -1;
        if (pos >= 0) {
          const ch = propsRaw.charCodeAt(pos);
          const around = propsRaw.slice(Math.max(0, pos - 20), pos + 20);
          logger.error(`Failed to parse props for "${name}" at position ${pos} (char U+${ch.toString(16).padStart(4, '0')}, len=${propsRaw.length}):`, JSON.stringify(around));
        } else {
          logger.error(`Failed to parse props for "${name}" (len=${propsRaw.length}):`, err.message);
        }
      }
      throw err;
    }
    // `transformError` makes `<svelte:boundary>` work for client-side errors, like a throw inside `$effect` after
    // hydration. It returns an Error in the same shape as the SSR transformError, `message` enumerable to match, so
    // user-written `failed` snippets can rely on `error instanceof Error`.
    const transformError = (err: unknown): Error => {
      const e = err instanceof Error ? err : new Error(String(err));
      logger.error(`Island "${name}" runtime error:`, e);
      const out = isDev ? e : new Error('Island error');
      Object.defineProperty(out, 'message', {
        value: out.message,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      return out;
    };
    const clientOnly = this.hasAttribute('client-only');
    let instance: Record<string, unknown>;
    if (clientOnly) {
      // mochi:clientOnly islands have no SSR HTML — the wrapper holds optional
      // fallback content. Remove it exactly when the real component mounts.
      this.innerHTML = '';
      instance = mount(Component, { target: this, props, transformError });
    } else {
      instance = hydrate(Component, { target: this, props, transformError });
    }
    // On the element rather than an import because the reloading island that calls it ships in
    // a separate, Svelte-free bundle. Deliberately not `disconnectedCallback`: a DOM move
    // disconnects too, and unmounting there would destroy state on every reparent.
    this._unmount = () => {
      this._unmount = undefined;
      this.removeAttribute(STATE_ATTR);
      void unmount(instance);
    };
    this.setAttribute(STATE_ATTR, 'hydrated');
    logger.log(clientOnly ? 'Mounted' : 'Hydrated', name);
  }
}

if (!customElements.get('mochi-hydratable-island')) {
  customElements.define('mochi-hydratable-island', HydratableIsland);
}
