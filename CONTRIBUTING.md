# Contributing to `@jvault/sdk`

Repository process. It lives here rather than in `README.md` because the
readme ships to npm and none of this is actionable from an installed
package. Release steps are in `RELEASING.md`.

Source, issues and pull requests:
<https://github.com/JVault-app/jvault-sdk>.

```sh
pnpm install
pnpm check       # typecheck → lint → build → test → publint + attw
```

Individual steps: `pnpm test`, `typecheck`, `lint`, `build`, `verify:pkg`. The
build runs **before** the tests, not after: two suites
(`src/react/bundle.test.ts` and `test/dist-identity.test.ts`) assert against the
built `dist/` — that React never reaches the core bundle, and that both entry
points share one error taxonomy — and a stale `dist/` makes them measure the
previous commit. Everything runs from a bare clone; nothing here needs a JVault
service, an API key or a wallet.

**Two fixtures are vendored, and neither is editable by hand.** Both are
generated from things this repository cannot see — the JVault web app's live
transaction builders, and the live public API — so JVault regenerates them and
ships the result here. If one looks wrong, that is an issue to file, not a diff
to write; correcting a capture by editing it destroys the only property that
makes it worth having.

- `test/fixtures/staking-v2-golden.json` — transaction vectors produced by the
  builders behind every live stake, unstake and claim on jvault.xyz.
  `src/messages/golden.test.ts` rebuilds each one through the SDK and asserts
  the BOCs are byte-identical. A vector the SDK cannot express is a hole in the
  SDK's API, not a reason to edit the fixture, and any diff in this file is a
  chain-visible change.
- `test/fixtures/api-live-capture.json` — a byte-for-byte capture of what the
  public API v1 actually returns, decoded by `src/api/contract.test.ts`. It
  exists because a hand-written test asserts whatever shape its author assumed;
  only a capture of the live response catches the endpoint and the decoder
  disagreeing about a field name. See
  `test/fixtures/README-api-capture.md`.

Pool creation has a third gate that cannot live here at all: it builds the same
deploy payload with the SDK and with the JVault web app's own builder and
compares the BOCs byte for byte, so it has to run where both builders exist — on
JVault's side, against the published package. A change to `buildDeployPoolBody`
is a change that gate has to clear.

**The public surface.** `src/index.ts` is curated by hand — no `export *` — and
`src/client/public-surface.test.ts` writes the list out longhand. Adding a name
is a promise to keep it working; removing one is a breaking change for somebody.
Both should show up in review, which is what that test is for.

Runnable examples live in `examples/` — `quickstart.ts`, `positions.ts` and
`referral.ts`, each reading real mainnet state and printing the decoded
transaction instead of sending it. They are source-tree only, like everything
else in this section: the published tarball is `dist/`, this file, `CHANGELOG.md`
and `LICENSE`, and nothing else — so a path named on this page is a path in the
repository, not in the package you installed.

---
