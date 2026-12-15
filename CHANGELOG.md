# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.2] - 2026-12-15

### Changed

- Package `author` now matches the npm maintainer account, as required for n8n Creator Portal verification.
- The publish workflow runs only when a GitHub release is published.

## [0.1.1] - 2026-12-15

### Changed

- Releases are now published with npm Trusted Publishing (OIDC) from GitHub Actions. No npm token is stored in the repository.
- README shows the npm version badge.

## [0.1.0] - 2026-12-15

First public release.

### Added

- `Custom URL` environment in the `bKash API` credential, with a `Custom Base URL` field, to call a mock server or another bKash API host.
- Zero-dependency mock bKash server (`npm run mock`) with a fake payment page, token expiry, the hourly grant limit, test-wallet failures, agreements and refunds.
- End-to-end tests that run the built node against the mock server.
- `bKash API` credential with Sandbox and Production environments. The token grant is cached in an expirable field, so bKash's limit of two grants per hour is respected.
- `bKash` node:
  - Payment: Create (mode `0011` checkout or `0001` with an agreement), Execute, Query.
  - Agreement: Create (mode `0000`), Execute, Query, Cancel.
  - Transaction: Search, Refund.
- 30-second timeout on every request, a bKash `statusCode` check, Continue On Fail support, and `usableAsTool`.
- Offline tests that check request shapes.
- Example workflow `examples/payment-flow.json`.
- GitHub Actions CI, plus npm publishing with provenance.

[0.1.2]: https://github.com/hasibulrag/n8n-nodes-bkash/releases/tag/v0.1.2
[0.1.1]: https://github.com/hasibulrag/n8n-nodes-bkash/releases/tag/v0.1.1
[0.1.0]: https://github.com/hasibulrag/n8n-nodes-bkash/releases/tag/v0.1.0
