import { Browser, type BrowserPage, type BrowserWindow, type HTMLElement } from 'happy-dom';

const HANDLE = 44;
const TRACK_WIDTH = 344;
const SLIDE_PX = TRACK_WIDTH - HANDLE;

export interface VisitorOptions {
  /** Edits the served interstitial before it loads, to reach states that otherwise take minutes. */
  rewriteHtml?: (html: string) => string;
  /** Answers the verify POST in the server's place. */
  refuseVerify?: boolean;
  /** Drops `setInterval`, to prove that something works without waiting for a timer. */
  noIntervals?: boolean;
  colorScheme?: 'light' | 'dark';
  /** Keeps no cookie, like a browser set to block them. */
  blockCookies?: boolean;
  /** Throws on storage access, which browsers do as soon as cookies are blocked. */
  blockStorage?: boolean;
  /** Loads every page as if it were inside an iframe. */
  framed?: boolean;
  /** Fetches linked stylesheets, which happy-dom leaves off by default, for a test that reads computed styles. */
  loadStylesheets?: boolean;
}

/** A browser tab running the interstitial's real client bundle against a real server. */
export class Visitor {
  verifyPosts = 0;
  pageLoads = 0;
  readonly options: VisitorOptions;
  private readonly browser: Browser;
  private readonly page: BrowserPage;
  private sessionStorage: BrowserWindow['sessionStorage'] | undefined;
  private navigatedAt = 0;
  private navigationType: 'navigate' | 'reload' = 'navigate';

  constructor(base: string, options: VisitorOptions = {}) {
    this.options = options;
    this.browser = new Browser({
      settings: {
        enableJavaScriptEvaluation: true,
        suppressInsecureJavaScriptEnvironmentWarning: true,
        enableCSSFileLoading: options.loadStylesheets ?? false,
        device: { prefersColorScheme: options.colorScheme ?? 'light' },
        navigation: {
          beforeContentCallback: (window) => {
            stubLayout(window);
            if (this.options.noIntervals) {
              Object.assign(window, { setInterval: () => 0 });
            }
            // happy-dom starts each document with empty session storage, where a real tab keeps it across reloads.
            this.sessionStorage ??= window.sessionStorage;
            Object.defineProperty(window, 'sessionStorage', {
              configurable: true,
              get: () => {
                if (this.options.blockStorage) {
                  throw new window.DOMException('Access is denied for this document.', 'SecurityError');
                }
                return this.sessionStorage;
              },
            });
            // happy-dom counts from the start of the process, where a browser counts from the navigation.
            const { navigatedAt, navigationType: type } = this;
            const performance = { now: () => Date.now() - navigatedAt, getEntriesByType: () => [{ type }] };
            Object.defineProperty(window, 'performance', { configurable: true, value: performance });
            this.navigationType = 'reload';
            // happy-dom's top window is another object than `self` even outside an iframe.
            Object.defineProperty(window, 'top', { configurable: true, value: this.options.framed ? {} : window.self });
          },
        },
        fetch: {
          // Browsers send Origin on a same-origin POST and happy-dom doesn't, so CSRF would refuse the verify request.
          requestHeaders: [{ url: /\/protection\/verify/, headers: { Origin: base } }],
          interceptor: {
            beforeAsyncRequest: async ({ request, window }) => {
              const { pathname, search } = new URL(request.url);
              if (!pathname.startsWith('/_mochi/') && search === '') {
                this.pageLoads++;
                this.navigatedAt = Date.now();
              }
              if (!pathname.includes('/protection/verify')) {
                return undefined;
              }
              this.verifyPosts++;
              return this.options.refuseVerify ? new window.Response('{"error":"refused"}', { status: 403 }) : undefined;
            },
            afterAsyncResponse: async ({ response, window }) => {
              if (!this.options.rewriteHtml || !response.headers.get('Content-Type')?.includes('text/html')) {
                return undefined;
              }
              const html = this.options.rewriteHtml(await response.text());
              return new window.Response(html, { status: response.status, headers: response.headers });
            },
          },
        },
      },
    });
    const jar = this.browser.defaultContext.cookieContainer;
    const addCookies = jar.addCookies.bind(jar);
    jar.addCookies = (cookies) => (this.options.blockCookies ? { changed: [], deleted: [] } : addCookies(cookies));
    this.page = this.browser.newPage();
  }

  async open(url: string): Promise<void> {
    this.navigationType = 'navigate';
    await this.page.goto(url);
  }

  get window(): BrowserWindow {
    return this.page.mainFrame.window;
  }

  /** Empty while a navigation swaps the document. */
  html(): string {
    return this.window?.document?.body?.innerHTML ?? '';
  }

  text(selector: string): string | undefined {
    return this.window?.document?.querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim();
  }

  async waitForText(selector: string, want: string, timeoutMs = 10_000): Promise<void> {
    await this.waitUntil(() => this.text(selector)?.includes(want) === true, `"${want}" in ${selector}`, timeoutMs);
  }

  async waitUntil(predicate: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for ${what}; the page shows: ${this.text('body')}`);
      }
      await Bun.sleep(5);
    }
  }

  slideWithKeyboard(): void {
    for (let i = 0; i < 10; i++) {
      this.handle().dispatchEvent(new this.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    }
  }

  slideWithPointer(pointerType: 'mouse' | 'touch', distance = SLIDE_PX): void {
    const send = (type: string, clientX: number) =>
      this.handle().dispatchEvent(new this.window.PointerEvent(type, { pointerId: 1, pointerType, clientX, bubbles: true, cancelable: true }));
    send('pointerdown', 0);
    send('pointermove', distance / 2);
    send('pointermove', distance);
    send('pointerup', distance);
  }

  clickRetry(): void {
    (this.window.document.querySelector('button.error-box') as HTMLElement).click();
  }

  forgetCookies(): void {
    this.browser.defaultContext.cookieContainer.clearCookies();
  }

  /** What a tab switch, a wake-up or a restored tab delivers. */
  changeVisibility(hidden: boolean): void {
    Object.defineProperty(this.window.document, 'hidden', { configurable: true, value: hidden });
    this.window.document.dispatchEvent(new this.window.Event('visibilitychange'));
  }

  setOnline(online: boolean): void {
    Object.defineProperty(this.window.navigator, 'onLine', { configurable: true, value: online });
  }

  async close(): Promise<void> {
    await this.browser.close();
  }

  private handle() {
    const handle = this.window.document.querySelector('[role="slider"]');
    if (!handle) {
      throw new Error(`No slider; the page shows: ${this.text('body')}`);
    }
    return handle;
  }
}

/** happy-dom does no layout, and the slider measures its track to know where the end is. */
function stubLayout(window: BrowserWindow): void {
  Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get(this: Element) {
      return this.classList.contains('track') ? TRACK_WIDTH : 0;
    },
  });
  class ImmediateResizeObserver {
    constructor(private readonly callback: () => void) {}
    observe() {
      this.callback();
    }
    unobserve() {}
    disconnect() {}
  }
  Object.assign(window, { ResizeObserver: ImmediateResizeObserver });
}
