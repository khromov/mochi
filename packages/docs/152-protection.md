---
title: 'Protection Mode'
slug: protection
ogTitle: 'Browser-verification interstitial'
description: 'Cloudflare-style browser verification on your own infrastructure: an interstitial auto-solves the captcha proof-of-work and redeems it for a signed clearance cookie.'
---

<script>
  import { Image } from 'mochi-framework/image';
  import Callout from './_components/Callout.svelte';
  import SeeItInAction from './_components/SeeItInAction.svelte';
  import VersionNote from './_components/VersionNote.svelte';
  import ProtectionShellSource from './_components/ProtectionShellSource.svelte';
  import protectionShot from './images/protection.png';
</script>

## Protection Mode

<VersionNote since="0.10.0" message="Protection mode ships in 0.10.0." />

<figure>
  <Image src={protectionShot} size="doc" width={protectionShot.width} height={protectionShot.height} alt="The protection-mode interstitial: the Mochi logo, the text 'Please wait, we're validating your browser...', and the auto-captcha widget solving" />
  <figcaption>The built-in interstitial mid-verification — the widget solves the proof-of-work on its own and reloads into the page.</figcaption>
</figure>

Protection mode gates routes behind a browser check, like Cloudflare's "verifying your browser" page but on your own infrastructure. An unverified client gets a **403 interstitial page**: a hidden `<MochiCaptchaAuto />` island runs the [captcha](/docs/captcha/)'s hash chain and proof-of-work immediately — no slider — posts the solution to a built-in endpoint, receives a signed `HttpOnly` clearance cookie, and reloads into the real page. Every later request passes until the clearance expires.

```ts
await Mochi.serve({
  protection: { enabled: true },
  routes,
});
```

That alone protects every route made with a `Mochi.*` helper, server islands, `publicDir` files, and unmatched URLs handled by your `fetch` fallback. It does **not** protect raw Bun route values or `staticDirs`:

| Route                                                            | Protected                         | To protect it                                                   |
| ---------------------------------------------------------------- | --------------------------------- | --------------------------------------------------------------- |
| `Mochi.page`, `Mochi.api`, `Mochi.ws`, `Mochi.sse`, `Mochi.file` | Yes                               |                                                                 |
| Server islands                                                   | Yes                               |                                                                 |
| `publicDir` files                                                | Yes, unless `protectFiles: false` |                                                                 |
| Unmatched URLs with a `fetch` fallback                           | Yes                               |                                                                 |
| Plain function, `(req) => Response`                              | **No**                            | Wrap it in `Mochi.api()`                                        |
| Method map, `{ GET, POST }`                                      | **No**                            | Use one `Mochi.api()` handler that branches on `method`         |
| Static `Response`                                                | **No**                            | Return a new one from `Mochi.api()`                             |
| `Bun.file()`                                                     | **No**                            | Use `Mochi.file()`                                              |
| HTML import                                                      | **No**                            | Build the page with `Mochi.page()`                              |
| `staticDirs` mount                                               | **No**                            | Put the files in `publicDir`, or serve them with `Mochi.file()` |
| Framework assets and image endpoints                             | **No**                            | Not possible, see [below](#choosing-what-to-protect)            |

```ts
routes: {
  '/export': () => new Response(csv), // not protected
  '/report': Mochi.api(() => new Response(csv)), // protected
},
```

Raw Bun route values and `staticDirs` skip Mochi's request pipeline: `protect()` is never called for them, and [`handle` middleware](/docs/middleware/) does not run, so it cannot gate them either.

### Slide to confirm

The default `mode: 'auto'` needs no human action, so an automated crawler that runs a real browser passes it. `mode: 'slide'` makes the visitor drag the [captcha slider](/docs/captcha/) first:

```ts
protection: { enabled: true, mode: 'slide' },
```

Nothing runs until the visitor slides, with a mouse, touch, or the right arrow key. The widget then solves the proof-of-work, submits it, and reloads into the page. There is no button to press. If the page stays open past the captcha's `maxAgeMs` (15 minutes), it reloads for a new challenge once its tab is visible and online.

In this mode the verify endpoint also refuses a token younger than one second. The widget sends no solution before two seconds, and waits a second longer after each refusal, so a quick visitor waits a moment instead of being refused. With several instances, the clocks may differ by up to a second before a quick visitor has to retry; see [Clock skew](/docs/captcha/#clock-skew). The floor is fixed: `captcha.minAgeMs` does not change it.

Switching an app to `slide` challenges visitors again who passed the automatic check.

<Callout type="warning">

**The server cannot see the slide.** It checks only the token's age and the proof-of-work. A script written for your site can wait a second, solve the proof-of-work without sliding, or drag the handle itself. Slide mode stops crawlers that only load pages; it does not prove humanity and does not replace rate limiting.

</Callout>

### Choosing what to protect

`protect()` is an optional callback that runs on every request Mochi can gate; return `true` to protect a resource. It receives `{ kind, route, params, url, request }`, so branching on the kind is one line:

```ts
protection: {
  enabled: true,
  // Only APIs need verification; pages stay open.
  protect: ({ kind }) => kind === 'api',
},
```

`kind` is `'page' | 'api' | 'ws' | 'sse' | 'island' | 'file' | 'fallback'`. A `protect()` that throws counts as protected (fail closed).

To protect a part of your app, check `route` and `url.pathname`, and protect the request if either one is in that part:

```ts
protection: {
  enabled: true,
  protect: ({ kind, route, params, url }) => {
    if (kind === 'fallback' || route === '/*') return true;
    if (kind === 'island') return params.componentName.startsWith('MemberList_');
    return [route, url.pathname].some((p) => p === '/members' || p?.startsWith('/members/'));
  },
},
```

- `kind === 'fallback'` is everything that your own `fetch` function answers. No route matched there, so only the pathname is left, and that is not safe alone. This example protects all of it.
- `route === '/*'` is a route that answers every path. Its `kind` is `'page'` or `'api'`, but it has the same problem: its name does not say which page it answers.
- `kind === 'island'` is a server island. **An island on a member page is open unless you name it in this line**, because all islands share one route. Its `componentName` is the name of the component and a code that Mochi adds, such as `MemberList_ab12cd34`.
- `route` is the route that answers the request, such as `'/members/:id'`. For a `publicDir` file it is the path in the URL, such as `'/members/map.pdf'`.
- `params` holds the values from the path, such as `{ id: '42' }`.

<Callout type="danger">

**Do not check `url.pathname` alone.** A client can send `GET /members/../open`. Your route `'/members/*'` runs, because Bun does not treat `..` in a special way. But in `url.pathname`, `..` means "go up one level", so it is `'/open'`. Checking `route` as well catches this request.

</Callout>

Do not check `route` alone either. A route with another name can answer a path in this part: `'/:section/settings'` answers `/members/settings`. If you have a route like this, [also check its param](/docs/middleware/#block-an-area), because a client can write `/members/settings` as `/%6Dembers/settings`, and `url.pathname` does not change that. To decide per page, per item or per file, see [What to check](/docs/middleware/#what-to-check).

Never gated, regardless of `protect()`: framework client assets (the interstitial must load its own JS/CSS), the image and local-asset endpoints (their URLs are server-minted and signed), warmup self-requests, the verify endpoint itself, and unmatched 404s with no `fetch` fallback. `publicDir` static files **are** gated (as kind `file`) — set `protectFiles: false` to leave them open. A blocked POST never gets the interstitial — solving one ends in a reload, which would re-submit the form — so non-GET requests fail as JSON instead.

### What a blocked client sees

| Kind                            | Response                                                   |
| ------------------------------- | ---------------------------------------------------------- |
| `page`, `fallback` (GET / HEAD) | The interstitial HTML — `403`, `Cache-Control: no-store`   |
| `api`, and any non-GET request  | `403` JSON: `{ "error": "Browser verification required" }` |
| `ws`, `sse`, `island`, `file`   | Plain `403`                                                |

A browser calling a protected API from an already-cleared page carries the cookie automatically, so in practice only direct, cookie-less clients see the API 403. The non-HTML bodies use `blockedMessage` (default shown above).

### When the cookie gets lost

A visitor who passed the check has a cookie that says so. If the browser does not keep that cookie, the visitor cannot get in. So before the widget reloads the page, it asks the server if the cookie came back. If it did not, the page stays where it is and shows this message, with a **Try again** button:

> This site needs cookies to check your browser. Allow cookies for this site, then try again.

To write your own text, set `cookiesLabel` in your [own interstitial](#customizing-the-interstitial):

```svelte
<MochiCaptchaAuto mochi:hydrate {...props} cookiesLabel="Our shop needs cookies. Please allow them, then try again." />
```

Do you see the message although your browser allows cookies? Then look for one of these mistakes:

| Mistake                                                                                                            | Example                                                                                         | Fix                                                                             |
| ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `proxy.origin` starts with `https://`, but you open the site with `http://`. Browsers do not keep the cookie then. | `proxy.origin` is `https://shop.example`, and you open `http://192.168.1.20:3333` on your phone | Open the `https://` address, or set `proxy.origin` to the address that you open |
| A proxy or CDN in front of your app removes the cookie.                                                            | An nginx rule with `proxy_hide_header Set-Cookie`                                               | Let `Set-Cookie` and `Cookie` through                                           |

For the first mistake, the server log names the two addresses that do not match. In production, the visitor sees "Verification failed — Try again" instead of the message about cookies.

On a page inside an iframe on another website, browsers never send the cookie, so allowing cookies does not help. The visitor gets a link instead: "This page can't check your browser inside another website. Open it in its own tab." (`embeddedLabel`). If other websites may show a page of yours, do not protect that page:

```ts
protection: {
  enabled: true,
  // blog.example shows /widget in an iframe.
  protect: ({ route }) => route !== '/widget',
},
```

This opens only the page itself. If the page needs files from `publicDir`, an API or a server island, do not protect those either.

### Options

```ts
protection: {
  enabled: true,
  protect: ({ kind }) => kind === 'page', // which requests to protect; default: all
  mode: 'slide',                  // wait for the visitor to slide; default 'auto'
  bits: 19,                       // PoW difficulty; default 19
  maxAgeMs: 4 * 60 * 60 * 1000,   // clearance lifetime; default 4 hours
  maxAttempts: 5,                 // failed tries before the widget gives up; default 5
  protectFiles: true,             // gate publicDir static files too; default true
  cookieName: '_mochi_clearance', // clearance cookie name; default shown
  blockedMessage: 'Members only', // non-HTML 403 body; string or (ctx) => string
  page: './src/ProtectionShell.svelte', // custom interstitial component
},
```

- **`mode`** — `'auto'` solves on its own, `'slide'` waits for the visitor to [slide](#slide-to-confirm). Default: `'auto'`.
- **`bits`** — proof-of-work difficulty in leading zero bits; each extra bit doubles the expected work. Default: 19.
- **`maxAgeMs`** — how long a passed verification lasts. The clearance is a sealed `{ iat }` token in the clearance cookie (`HttpOnly`, `SameSite=Lax`, `Path=/`, `Secure` on https); both the cookie's `Max-Age` and the server-side check use this value. It's keyed off `MOCHI_KEY`, so clearances survive restarts and work across instances.
- **`maxAttempts`** — after this many failed verification attempts the widget stops retrying and shows a terminal message instead (the `exhaustedLabel` prop on `<MochiCaptchaAuto />`). A reload that leads straight back to the interstitial also counts. The count lives in `sessionStorage`, so closing the tab resets it. Default: 5.
- **`protectFiles`** — also gate `publicDir` static files (they hit `protect()` as kind `file`). Default: `true`.
- **`cookieName`** — rename the clearance cookie. Default: `_mochi_clearance`.
- **`blockedMessage`** — the 403 body blocked non-HTML kinds receive: the `error` field of the api JSON and the plain-text body for `ws`/`sse`/`island`/`file`. A string, or a callback receiving the same context as `protect()`. Default: `"Browser verification required"`.
- **`page`** — a Svelte component rendered as the interstitial, exactly like `errorPage` for error pages. See below.

### Customizing the interstitial

Point `page` at your own Svelte component. It renders through your app's HTML shell, receives `MochiProtectionPageProps` — `{ token, bits, solveBudgetMs, verifyUrl, maxAttempts, mode, tokenMaxAgeMs }` — and only has to spread them onto `<MochiCaptchaAuto />`, which does the solving and submitting.

```svelte
<script lang="ts">
  import { MochiCaptchaAuto } from 'mochi-framework/components';
  import type { MochiProtectionPageProps } from 'mochi-framework';

  let props: MochiProtectionPageProps = $props();
</script>

<h1>{props.mode === 'slide' ? 'Slide to enter' : 'One moment…'}</h1>
<MochiCaptchaAuto mochi:hydrate {...props} label="Slide to enter" />
```

With `mode="slide"` the widget shows the slider, and `label` sets its hint and accessible name. A page that passes the props one by one must include `mode` and `tokenMaxAgeMs`: without `mode` the widget solves on its own, and the endpoint refuses a solution that takes less than a second. The slider reads the captcha's [CSS custom properties](/docs/captcha/#theming).

The widget's root, `.captcha-auto`, names its progress in `data-phase`: `idle` while slide mode waits for the visitor, then `solving`, `submitting` and `verified`, or `error`, `exhausted` or `cookies` when it stopped. Style the page around it with `:has()`:

```css
main:has(.captcha-auto[data-phase='verified']) h1 {
  opacity: 0.5;
}
```

The built-in default below is a great natural starting point — copy it and restyle. This is the component's live source, read from the installed `mochi-framework`:

<ProtectionShellSource />

<Callout type="warning">

In production the verify POST goes through the same origin-header CSRF check as every Mochi form, so `proxy.origin` (or `proxy.hostHeader`) must be configured — without it every verification fails, and after `maxAttempts` tries visitors are told their browser couldn't be verified.

</Callout>

<Callout type="info">

Caching a protected route — Mochi's cache or a CDN — only works if the cache key varies on the clearance cookie (`Vary: Cookie`, honoring `_mochi_clearance` or your `cookieName`). A cache that ignores it will serve cached pages to unverified visitors, bypassing the gate entirely.

</Callout>

### Testing protected routes

`solveCaptcha()` solves a minted challenge server-side, so a test can clear itself without a browser:

```ts
import { mintCaptcha, solveCaptcha } from 'mochi-framework';

const fields = solveCaptcha(mintCaptcha());
const form = new FormData();
form.set('captcha_token', fields.captcha_token);
form.set('captcha_pow', fields.captcha_pow);
const res = await fetch(`${base}/_mochi/protection/verify`, { method: 'POST', body: form, headers: { origin: base } });
const cookie = res.headers.get('Set-Cookie'); // send this on protected requests
```

Lower `captcha: { bits: 8 }` in the test server so the solve takes milliseconds. Mind that the verify endpoint refuses tokens minted below the protection difficulty — if you set `protection.bits` above the captcha default, mint with `mintCaptcha({ bits })` to match. With `mode: 'slide'`, wait at least a second between minting and posting.

<SeeItInAction
demos={[
{ href: "/demos/protection/", title: "Protection Mode", hook: "A Cloudflare-style browser check — the interstitial auto-solves the proof-of-work and redeems it for a clearance cookie." },
]}
/>

### API

| Export                                            | What it is                                    |
| ------------------------------------------------- | --------------------------------------------- |
| `PROTECTION_CLEARANCE_COOKIE`                     | The default clearance cookie name             |
| `DEFAULT_PROTECTION_MAX_AGE_MS`                   | Default clearance lifetime (4 hours)          |
| `DEFAULT_PROTECTION_MAX_ATTEMPTS`                 | Default verification attempt cut-off (5)      |
| `MochiProtectionOptions`                          | The `Mochi.serve({ protection })` option type |
| `MochiProtectionContext` / `MochiProtectionKind`  | What `protect()` receives                     |
| `MochiProtectionMode`                             | `'auto' \| 'slide'`                           |
| `MochiProtectionPageProps`                        | Props a custom `page` component receives      |
| `PROTECTION_SHELL_COMPONENT`                      | Absolute path of the built-in interstitial    |
| `MochiCaptchaAuto` (`mochi-framework/components`) | The widget the interstitial uses, either mode |
