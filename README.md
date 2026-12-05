# Auto Containers

https://addons.mozilla.org/en-GB/firefox/addon/auto-containers/

Firefox addon that aims to provide automatic domain isolation using Firefox containers, 
to reduce cross-site data tracking.

**Public Suffix List**

`shared/publicSuffixList.js` is a generated copy of the
[Public Suffix List](https://publicsuffix.org/), used to tell which domains belong to the
same site. `bun run update-psl` downloads the current list and regenerates the file.

**Tests**

Tests in `tests/e2e/` run in a real Firefox, launched with a temporary profile that is deleted
afterwards. Tests in `tests/unit/` check the rule matching and sorting without a browser.

1. `bun install`
2. Copy `.env.example` to `.env` and set `FIREFOX_BIN` to the Firefox executable
3. `bun test` (set `HEADED=1` to watch the browser), `bun run test:unit` for the unit tests
   only, or `bun run check` to also run `web-ext lint` afterwards, the same linter AMO runs
   on submission.
