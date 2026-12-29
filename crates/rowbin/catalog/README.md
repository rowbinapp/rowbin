# Offline provider metadata

`2026-12-28.json.gz` is the gzip-compressed JSON response from
[models.dev](https://models.dev/api.json) on December 28, 2026. The uncompressed source is
7,512,803 bytes with SHA-256 `68db9eaff372543e5cf51192a04b0e2600a701875b269199763cf266f9f8a8df`.
See the [upstream project](https://github.com/anomalyco/models.dev) and [MIT license](LICENSE).

The Rust build embeds the snapshot. The parser selects a limited set of display fields
and overlays the fixed API and local presets from `src/providers/catalog.rs`. It treats
catalog-only entries as metadata. Catalog endpoint suggestions require explicit configuration.
`rowbin providers catalog --refresh` validates and replaces only a user's private local cache.

To update the baseline, download the JSON, verify its provenance and license, review
provider changes, then use `gzip -n -9` to compress it under the new date. Update the
embedded path and version, record the uncompressed size and digest, and run the catalog
unit, integration and browser tests. Keep distribution notices in sync.
