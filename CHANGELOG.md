# Changelog

Notable changes to avise, newest first. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
follows [semantic versioning](https://semver.org/spec/v2.0.0.html) — with the
caveat that it is pre-1.0, so a minor bump may still change behaviour you were
relying on.

The release workflow also builds GitHub release notes with
`gh release create --generate-notes`. Those list merged pull requests and
credit whoever wrote the code. This file is the layer on top, and exists for
one thing the generated notes cannot do.

## Crediting the person who asked

**An entry that exists because somebody asked for it names them.**

```md
### Added
- `avise guard --explain <path>` says why a write there would be refused,
  before it bites. Asked for by @octocat (#123).
```

Writing the code is the cheap half. The report that said *"the refusal does not
tell me whether waiting will help"* is the expensive half, and it comes from
somebody under no obligation to produce it. This project cannot pay anybody and
ships no telemetry, so public credit for having been right is the only thing it
has to trade.

The rule needs edges, because the point of a convention is that it survives the
maintainer's mood:

- **Credit the person who asked, not the person who implemented.** The
  generated release notes already credit the author of the change.
- **If they are the same person, no credit line.** Self-credit is noise.
- **The `from-user` label on the closed issue is what makes an entry owe a
  credit.** That is the mechanical link: if the pull request closes a
  `from-user` issue, the entry names its author.
- **`@handle` by default**, a plain name if they asked to be called that,
  nothing at all if they asked for nothing. Never an email address.
- **Credit the report even when the fix is nothing like what they suggested**,
  and even when the fix turns out to be a documentation change. Being right
  about the problem is the contribution.
- **Do not credit** a maintainer's own issue, a bot's, or a scanner alert. The
  label is the test, and those do not get it.

If a release goes out and an entry that owed a credit does not have one, that is
worth fixing in a follow-up commit rather than leaving. The file is not
load-bearing for anything automated, so nothing breaks if you edit history
here — which is exactly why the only thing holding the convention up is that it
is written down.

## Unreleased

Nothing released yet. avise is pre-alpha; see
[`docs/adopters.md`](docs/adopters.md) for who is running it.
