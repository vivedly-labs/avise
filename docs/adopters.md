# Adopters

Who runs avise, added by themselves. avise sends no telemetry, so this page is
the only way the project learns who uses it: who to ask before a change that
might break somebody, and who to ask whether a change helped.

| who | what you coordinate | agents | since |
| --- | --- | --- | --- |

Nobody yet. avise is pre-alpha, and this table starts empty rather than being
seeded with the maintainer, an example company or a logo.

## Adding yourself

Open a pull request that adds one row, about you or your team:

- **who** — a person, team or company, as a name or a handle, with a link if
  you want one. Entirely your choice.
- **what you coordinate** — one line: a monorepo, a service, a bench harness.
- **agents** — roughly how many run at once. "2–3" is a fine answer.
- **since** — a month, such as `2026-12`, so a reader can tell a current row
  from a stale one.

You do not need to open an issue first. Every other pull request has to name
one, but a pull request that only adds or removes your own row here is the
kind a maintainer exempts with the `no-issue-needed` label (see
[`CONTRIBUTING.md`](../CONTRIBUTING.md)). Until that label is on, the
`issue-link` check shows red; that is expected, not a problem with your row.

The other checks still apply, and GitHub's web editor fails two of them by
default (its `patch-1` branch and "Update adopters.md" subject). Something like
this passes:

```bash
git switch -c docs/adopters-yourname
git commit -s -m "docs: add yourname to adopters"
```

## The rules this page keeps

- **Self-serve.** One row, one pull request, from the adopter. A maintainer
  never adds somebody else, and never adds a name from a private conversation:
  listing someone who did not ask to be listed is the one way this page can do
  real harm.
- **Not an endorsement, either way.** A row does not mean the project vouches
  for the adopter, or the adopter for the project.
- **Leaving is a pull request too, and needs no reason.** Remove your row and
  say nothing else if you like.
