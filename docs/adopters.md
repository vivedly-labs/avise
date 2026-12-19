# Who uses avise

A list anyone can add themselves to. It is not maintained by the project; it is
maintained by the people on it.

## The list

Nobody yet.

avise is pre-alpha and this page is new, so the table below is empty. It stays
empty until somebody adds themselves. No maintainer row, no example row, no
placeholder company, no logo wall — a seeded list is the one thing on a page
like this that a reader can check, and finding it was manufactured costs more
trust than an empty table ever could.

<!-- Add your row here, newest at the bottom, and delete nothing else. -->

| who | what you coordinate | agents | since |
|---|---|---|---|

## Why this page exists

Two reasons, and the second one matters more.

**A stranger has nothing else to go on.** The README says avise is maintained by
one person, that nobody reviews the code before it lands, and that OpenSSF
Scorecard scores Code-Review low here. All true, and all of it stays. But it is
the whole of what this repository says about risk, and against that there was no
evidence at all that anybody runs this.

**We do not know who to talk to.** avise ships no telemetry by construction —
`avise health` reads your local ledger, nothing is phoned home, and that
decision is worth keeping. The cost of it is that the project has no idea who
its users are. There is no list to warn when a change would break somebody, and
nobody to ask "did that actually help?" after shipping a request. This page is
the only version of that list this project is willing to have: one you wrote
yourself, and can leave.

## What a row says

| column | what goes in it |
|---|---|
| **who** | You, your team, or your company — a name or a handle, with a link if you want one. Entirely your choice how identifiable it is. |
| **what you coordinate** | One line. A monorepo, a service, a bench harness. This is what tells us whether the conflict matrix is being exercised on the shapes it was designed for. |
| **agents** | Roughly how many agents run at once. "2–3" is a fine answer. |
| **since** | A month, like `2026-11`. Lets a reader tell a current list from a stale one. |

Nothing else. No seat count, no stack, no contact address — a row should not be
worth scraping.

## Adding yourself

Open a pull request that adds one row. That is the whole process.

- **You do not need an issue first.** `issue-link` is a required check on every
  pull request in this repository, and it is deliberately not a gate you have to
  clear to say you use the thing. Title the pull request
  `docs: add <who> to adopters`; a maintainer will add `no-issue-needed`, which
  exists for exactly this.
- **Sign off the commit** with `git commit -s`. That one is not waivable — see
  [`CONTRIBUTING.md`](../CONTRIBUTING.md).
- **Only add yourself.** A maintainer does not add somebody else, and does not
  add a name that came up in a private conversation. Listing a user who did not
  ask to be listed is the one way this page does real harm.
- **Leaving is a pull request too, and needs no reason.** Delete your row; it
  gets merged. Nobody will ask why, and nothing is recorded beyond the commit
  that removes it. A list you cannot leave is a list people will not join.

## What a row does not mean

Not an endorsement, in either direction. A row does not mean this project
vouches for the person or company in it, and it does not mean they vouch for
avise. It means they said they run it, in a month that is written next to their
name.

If you use avise and would rather not say so publicly, that is a completely
normal position and nothing here is asking you to change it. If you have hit
something, the thing we actually want is a
[user request](https://github.com/vivedly-labs/avise/issues/new?template=user_request.yml) —
three questions, and more use to this project than a row on a list.
