# Releases

Pushing a stable version tag such as `v1.0.0` runs `.github/workflows/release.yml`:

1. **Binaries.** `scripts/build-release.sh` builds `dist/` with no Google client id, embeds it into the server
   (`scripts/embed-assets.mjs`, precompressed) and compiles one executable per target with `bun build --compile`: Linux
   x64 and arm64, macOS arm64, Windows x64.
2. **Smoke tests.** Each binary runs `scripts/smoke-release.sh` on a runner of its own platform: start, serve the app, back
   up and restore, gc, and the loopback-only default.
3. **Publish.** The binaries, offline license files and `SHA256SUMS` are attached to a GitHub release, and a Docker image (`Dockerfile`, Linux x64 and
   arm64) is pushed to GitHub Container Registry as the tag and `latest`.

Ready pull requests that touch `server/**`, the `Dockerfile` or the release scripts run steps 1 and 2, and build and
smoke-test the Docker image on both platforms, without publishing anything. Draft PRs skip them, because the macOS and Windows runners
are billed at a multiple of Linux minutes.

`.github/workflows/smoke.yml` builds and smoke-tests the Linux binary on every ready PR and every push to `main`, as a
cheaper check.

Release binaries are unsigned. The standalone server and Docker image serve the core license
at `/LICENSE.txt` and bundled dependency notices at `/third-party-licenses.txt`. The release workflow
uploads standalone executables with separate notice files. Each embeds [Bun 1.4.0 notices](../bun-notices.txt) at `/bun-notices.txt`.
When updating Bun, update both build workflows and the notices together.

## Versioning

QueryCast follows [Semantic Versioning](https://semver.org/).

- **Major** for breaking changes.
- **Minor** for backwards-compatible features.
- **Patch** for backwards-compatible fixes and refinements.

Before 1.0, increment the minor version for breaking changes instead.

Document breaking changes and required upgrade steps in the release notes. Never modify or reuse a published version.

## Before publishing

- Read the [licensing summary](../../LICENSING.md). Confirm a core build excludes Enterprise and private
  components. Check the checkout, browser bundle, executables and image separately.
- Compare the locked runtime dependencies and bundled assets with [third-party notices](../../THIRD_PARTY_NOTICES.md).
  For changed versions, copy their license, attribution and NOTICE text from the installed package or corresponding
  upstream revision. Check nested dependencies and code bundled inside workers and WebAssembly modules.
- Record the Bun version used to compile the executables. Review its runtime notices and relinking instructions
  for that version, plus the base image licenses. Verify the release actually supplies the applicable licenses,
  notices and required source or relinking materials.
- Test the documented quick start from a clean checkout. Verify the release links, container name, screenshots
  and the private vulnerability reporting channel from a contributor's perspective.
