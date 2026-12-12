# Release notes

One file per version: `<version>.md`, for example `0.1.6.md`. The file is the text of the GitHub
release: when the version tag is pushed, the Release workflow publishes it as the release
description (`node scripts/release.mjs notes <version>`), and a rebuild of the tag from the Actions
tab replaces the description with the file again. The About block of the app links to the release
of its own version, next to direct links to the release files.

Rules:

- Wrap lines as in the other docs: the script joins the lines of a paragraph or a list item,
  because GitHub shows every line break of a release text.
- The first line is `# ubms <version>`. It is not published: GitHub shows the release title
  ("ubms 0.1.6 (alpha)") above the text.
- Write for users: what is new, what changed, what to watch out for. Name the devices and the
  drivers. Internal refactoring belongs in the commit history, not here.
- Use full `https://github.com/supakov/ubms/...` URLs for links. Relative links would be dead on
  the release page, so `scripts/release.mjs` rejects them.
- End with the link to the full changelog (`compare/v<previous>...v<version>`).
- The file of the next version is the first change on its version branch (for example `v0.1.9`,
  see [docs/development.md](../development.md)) and collects the changes as they land there; it is
  complete when the release is tagged. `npm test` fails when the file of the current version
  (`package.json`) is missing, so a release cannot start without notes.

| Version | Notes |
| --- | --- |
| 0.1.9 (next release) | [0.1.9.md](0.1.9.md) |
| 0.1.8 | [0.1.8.md](0.1.8.md) |
| 0.1.7 | [0.1.7.md](0.1.7.md) |
| 0.1.6 | [0.1.6.md](0.1.6.md) |
| 0.1.5 | [0.1.5.md](0.1.5.md) |
| 0.1.4 | [0.1.4.md](0.1.4.md) |
| 0.1.3 | [0.1.3.md](0.1.3.md) |
| 0.1.2 | [0.1.2.md](0.1.2.md) |
| 0.1.1 | [0.1.1.md](0.1.1.md) |
| 0.1.0 | [0.1.0.md](0.1.0.md) |
