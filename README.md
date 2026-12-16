# @c9up/rosetta

Internationalization for Ream applications: request-scoped locales, ICU
messages, locale negotiation from `Accept-Language`, and catalogs loaded from
disk. Rosetta has no runtime npm dependency: message parsing,
content negotiation and YAML catalog loading are implemented in the package,
while locale data and formatting come from Node's built-in `Intl` APIs.

Rendering runs on `Intl`, so CLDR plural rules and number/date formatting track
the runtime instead of a table maintained here. Parsing is pure TypeScript:
each ICU message is parsed to an AST once per process and cached. The package
is platform-independent — no native binary, no build toolchain, and the same
behaviour on glibc, musl/Alpine and in the browser.

## Requirements

- Node.js 22 or newer
- JSON, YAML or YML translation catalogs

## Configuration

Register the provider and describe the locales in `config/i18n.ts`: the default
locale, the formatter, the fallback map and the loaders that read the catalogs.

```ts
// reamrc.ts
export default {
  providers: [() => import('@c9up/rosetta/i18n_provider')],
}
```

```ts
// config/i18n.ts
import { defineConfig, formatters, loaders } from '@c9up/rosetta'

export default defineConfig({
  defaultLocale: 'en',
  formatter: formatters.icu(),
  fallbackLocales: {
    'fr-CH': 'fr',
  },
  loaders: [
    loaders.fs({
      location: new URL('../resources/lang/', import.meta.url),
    }),
  ],
})
```

The `configure` export creates this config, a locale-detection middleware and
registers the provider when used by Ream's package configurator. The middleware
is registered FIRST in the router stack: it reads only the `Accept-Language`
header, so it needs nothing before it, and every middleware after it renders in
the request's locale. If you make it read the session or the signed-in user,
move it after the middleware that provides them.

## Translations

Catalogs live in one directory per locale, and each file is a namespace: the
key `greeting` of `en/messages.json` is translated as `messages.greeting`.

```text
resources/lang/
  en/messages.json
  fr/messages.yaml
```

```json
{
  "greeting": "Hello {name}",
  "items": "{count, plural, one {# item} other {# items}}"
}
```

```ts
import i18nManager from '@c9up/rosetta/services/main'

const i18n = i18nManager.locale('en')
i18n.t('messages.greeting', { name: 'John' })
i18n.t('messages.missing', {}, 'Fallback message')
```

Supported ICU constructs include interpolation, `select`, `plural`,
`selectordinal`, number skeletons, date/time styles, nested messages, offsets
and ICU apostrophe escaping. Plural rules and localized number/date output use
the runtime CLDR data through `Intl`.

Number and date styles render as the usual JavaScript ICU formatter renders
them:

- `percent`, `::percent` and `::%` take a fraction (0.26 prints "26%"), and
  `scale/N` multiplies on top of that (`::%x100` and `::percent scale/100` print
  0.26 as "2,600%");
- `{d, date, medium}` and the other classic date and time styles use fixed
  field sets, not `Intl`'s `dateStyle`/`timeStyle`: de-CH `medium` is
  "7. März 2026", and the long and full time styles show a short zone name
  ("GMT+1");
- `{v, number, currency}` with no currency code throws, and
  `precision-currency-cash` is ignored (`Intl` has no cash rounding).

Where that formatter ignores or misreads a skeleton token, rosetta follows the
ICU skeleton specification instead, so a message prints what it asks for:

| Token | rosetta | the usual formatter |
|---|---|---|
| `unit-width-iso-code` | `EUR 1,234.57` | `€1,234.57` |
| `unit-width-short` | `€1,234.57` | `EUR 1,234.57` |
| `.0+`, `.00*`, `@@*`, `precision-unlimited` | every fraction digit | three digits |
| `,?`, `group-min2` | `1234.568` | `1,234.568` |
| `decimal-always` | `0.` | `0` |
| `E00`, `EE+!00` | `1.235E03` | `01.235E3` |
| `integer-width/000`, `integer-width/##0` | truncates to `234.568` | throws |
| `permille` | 0.26 prints `260‰` | the bare number |
| an unknown token | throws | ignored |

## Formatting

Every `Intl`-backed helper is available both on a locale-scoped `i18n` instance
and on a standalone `Formatter`, which is the same class — `i18n` extends it.

```ts
import { Formatter } from '@c9up/rosetta'

const formatter = new Formatter('en-US')
formatter.formatNumber(1234567.89)                    // '1,234,567.89'
formatter.formatCurrency(1234.56, { currency: 'USD' }) // '$1,234.56'
formatter.formatRelativeTime(-1, 'day')                // '1 day ago'
formatter.formatList(['John', 'Jane', 'Bob'])          // 'John, Jane, and Bob'

formatter.switchLocale('fr')
formatter.formatNumber(1234.56)                        // '1 234,56'
```

`formatNumber`, `formatCurrency`, `formatDate`, `formatTime`,
`formatRelativeTime` (including `'auto'`), `formatPlural`, `formatList` and
`formatDisplayNames` all read the locale from the instance.

## HTTP, Inker And Validation

`@c9up/rosetta/middleware` detects the best supported locale from
`request.languages()` or `Accept-Language`, assigns a request-scoped `ctx.i18n`
instance and shares it with the view layer. Its static
`registerMessagesProvider` method connects a compatible request validator to
`i18n.createMessagesProvider()`; the provider does this at boot, and a request
the middleware did not run for keeps the validator's own messages.

For Ream templates, `@c9up/inker` is the template integration. When
Inker is installed, the provider registers the template plugin from
`@c9up/rosetta/plugins/inker`: the `i18n`, `t`, `getDefaultLocale` and
`getSupportedLocales` globals. `t()` and `i18n` answer in the request's locale
on every render path, whether through `ctx.view` or `inker.render(ctx, …)`.

## Typed Translation Keys

Catalogs are JSON/YAML read at runtime, so the compiler cannot see them.
`generateCatalogTypes` closes that gap: it reads your catalogs and emits a
declaration that types `t()` — unknown keys, misspelled variables and wrong
variable types all become compile errors.

```ts
// scripts/i18n-types.ts
import { writeFileSync } from 'node:fs'
import { generateCatalogTypes } from '@c9up/rosetta'
import i18nManager from '@c9up/rosetta/services/main'

await i18nManager.loadTranslations()
writeFileSync(
  'types/i18n.d.ts',
  generateCatalogTypes(i18nManager.getTranslations(), { referenceLocale: 'en' }),
)
```

The generated file augments `TranslationKeys` through declaration merging, the
way an application declares its own event list:

```ts
declare module '@c9up/rosetta' {
  interface TranslationKeys {
    'messages.greeting': { 'name': string | number }
    'messages.items': { 'count': number }
  }
}
```

```ts
i18n.t('messages.greeting', { name: 'Hugo' })  // ok
i18n.t('messages.greetingg', { name: 'Hugo' }) // error: unknown key
i18n.t('messages.greeting', { nam: 'Hugo' })   // error: no such variable
i18n.t('messages.items', { count: '2' })       // error: a plural takes a number
i18n.t('messages.items')                       // error: `count` is required
i18n.t('messages.plain', { count: 1 })         // error: takes no variables
```

Until you generate that file, `TranslationKeys` is empty and `t()` accepts
every string exactly as before — opting in is what turns the checks on.

## Checking Catalogs

Catalogs drift silently: a key lands in `en` and is forgotten in `fr`, a
variable is renamed in one locale only, a message is edited into invalid ICU.
None of it fails until a user with that locale reaches that key. `checkCatalogs`
reconciles every locale against a reference one and reports four kinds of drift
— missing keys, orphan keys (with a `did you mean` for typos), ICU variables
that disagree, and messages that no longer parse.

```ts
import { checkCatalogs, verifyCatalogs } from '@c9up/rosetta'

const findings = checkCatalogs(i18nManager.getTranslations(), {
  referenceLocale: 'en',
})
// [{ locale: 'fr', key: 'items', kind: 'param-mismatch',
//    detail: "expects n:plural, but 'en' declares count:plural" }]

// Boot guard — warns by default, `mode: 'throw'` to fail fast.
verifyCatalogs(i18nManager.getTranslations(), { referenceLocale: 'en' })
```

`runCatalogCheck(translations, opts)` prints the report and returns an exit
code, for a CI script: a missing translation is caught before deployment,
instead of being reported at run time once a request is already being served.

## Reloading

Translations are cached after boot. Reloading is atomic: a loader failure keeps
the previous complete catalog active.

A reload re-reads the loaders and keeps what was registered in code: the
`messages` given to the constructor stay under the loaded catalogs, and every
catalog added with `loadMessages(locale, messages)` stays on top of them, as it
was before the reload.

```ts
await i18nManager.reloadTranslations()
```

In development (`NODE_ENV=development`), the provider does it for you: when a
file under the config's `rootDir` changes, the catalogs are reloaded in place,
and the next `t()` returns the new text without a server restart. A file saved
half-written keeps the catalogs that were loaded, and the terminal says why.
Nothing is watched in any other environment.

## YAML Scope

The dependency-free YAML reader supports the catalog forms used by the package:
nested mappings, quoted and unquoted scalar values, comments, and literal or
folded block scalars. Block scalars load as YAML 1.2 defines them: chomping
(`|` keeps one final newline, `|-` none, `|+` all), folding, indentation
indicators (`|2`) and header comments. Unsupported constructs such as
sequences, flow mappings, anchors, aliases, tags and merge keys raise an error
instead of being silently partially loaded. JSON catalogs have no such YAML-specific restrictions.

## Upgrading To 0.2.0

The Rust N-API engine and its binary are gone; the package is pure TypeScript.

- Remove any `pnpm build:napi` step from your build or CI. There is no binary
  and no Rust toolchain to install.
- `isNativeAvailable()` is no longer exported. It reported whether the native
  binary had loaded, which is now always moot.

Nothing else changed: same API, same catalogs, and every message renders
exactly as before. Rendering already ran on `Intl` — the engine only parsed —
so this is a packaging change, not a behavioural one. Alpine/musl images, which
never had a binary to load, are unaffected.

## Entry Points

- `@c9up/rosetta`
- `@c9up/rosetta/provider` (alias: `@c9up/rosetta/i18n_provider`)
- `@c9up/rosetta/factories`
- `@c9up/rosetta/middleware`
- `@c9up/rosetta/configure`
- `@c9up/rosetta/plugins/inker`
- `@c9up/rosetta/repl`
- `@c9up/rosetta/types`
- `@c9up/rosetta/services/main`

## License

MIT
