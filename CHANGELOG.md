# Changelog

## [Unreleased]
- Clean republication (2026-12-25): the public tree was republished as a fresh scrubbed snapshot after a personal-data audit; all fixtures are synthetic and no customer, volunteer, or rate-card data ships in the tree.
- Live Edit + Annotate panel (flag `LIVE_EDIT`, migration 941): owner-session in-browser visual editing for app-rendered pages — element picker, instant CSS preview, versioned overrides with rollback (scopes: page / site / selector), served to every visitor; Annotate mode files element-pinned annotations with screenshots through the harness tool `harness_live_edit` (agents can list/resolve annotations, never write CSS; CSS writes are owner-session only, API keys refused).
- Video Editor app (flag `VIDEO_EDITOR`, migration 942): projects, media bin, timeline editor (video / text / audio tracks) and queued MP4 renders in both shells; every operation is also a catalog tool over REST + MCP (`apps/video-editor`), so an agent can assemble and render a cut under the same approval gates. Captions are text-track blocks burned in at render.

## [0.1.0] - 2026-12-25
- Initial public open-source release of RankHub under GNU AGPL-3.0 (with CLA + paid commercial license exception).
- Free ($0/month) self-hosted installation via Docker Compose or Node.js 22 + MariaDB 10.11+.
- Official managed HarnessBiz hosting ($37/month flat per workspace, unlimited seats, BYO-AI over MCP).
