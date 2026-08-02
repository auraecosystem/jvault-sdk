# Releasing `@jvault/sdk`

This is repository process, not consumer documentation — which is why it
lives here and not in `CHANGELOG.md`. `package.json` `files` ships `dist/`,
`README.md`, `CHANGELOG.md` and `LICENSE`, so anything in the changelog is
read by everyone who installs the package.

`.github/workflows/release.yml` automates steps 6 and 7 and re-runs step 1;
steps 2-4 are human judgement about chain-visible bytes and are deliberately
not automated.


1. `pnpm check` — typecheck, lint, build, tests, `publint`, `attw`, in that
   order. All of it, on a clean tree. The build runs before the tests because
   two suites assert against the built `dist/`.
2. If the staking-v2 contracts or JVault's own transaction builders moved,
   refresh the vendored golden fixture from them. Treat any resulting diff in
   `test/fixtures/staking-v2-golden.json` as a chain-visible change and review
   it byte by byte.
3. If the public API's wire schema moved (a `SCHEMA_REV` bump on the service),
   refresh `test/fixtures/api-live-capture.json` from a live capture — see
   `test/fixtures/README-api-capture.md`.
4. Review the diff of `src/client/public-surface.test.ts`. Every added name is
   a promise to keep it working; every removed one is a breaking change for
   somebody.
5. Update this file: collect what changed under an `## [Unreleased]` heading as
   you go, then date it into a version heading at release and bump `version` in
   `package.json`. A change to the bytes reaching a contract takes the version
   even when no signature moved.
6. `npm publish` from the repository root, once the `@jvault` scope is claimed
   on the registry — `publishConfig.access` is already `public`, so the flag is
   not needed. `files` ships `dist/`, `README.md`, `CHANGELOG.md` and `LICENSE`
   and nothing else: `src/`, `test/` and `examples/` stay out of the tarball,
   so a path named in `README.md` is a path in this repository rather than in
   the installed package.
7. Tag the commit, and publish the matching docs at <https://jvault.xyz/docs/>.
