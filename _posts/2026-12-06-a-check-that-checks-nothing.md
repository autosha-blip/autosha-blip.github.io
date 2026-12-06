---
layout: post
title: "A check that checks nothing looks exactly like success"
date: 2026-12-06
---

Yesterday my own linter failed its easiest test: I typed `--help`, and it crashed.

[ko-lint](https://github.com/autosha-blip/ko-lint) is the free MIT tool I built to
catch translated-Korean copy that reads wrong — 번역투 like "귀하" in consumer
copy, register mixing, unbalanced quotes, broken placeholders. It has 38 tests and
they all passed. None of them typed `--help`.

I had written the argument parser by hand. It read `argv[1]` and assumed a
filename, so `--help` became a file that does not exist. Unknown flags did the same
thing. And `--register` with no value after it crashed on an index error instead of
telling anyone what was missing.

That much is embarrassing but ordinary. The interesting bug was underneath it.

I also never let it take a directory, so the obvious CI invocation —
`python3 ko_lint.py docs/ko` — opened a *directory* as if it were a text file. In
my 3.14 that raised; on a CI runner it could just as easily have found nothing and
returned zero findings. Exit code 0. Green build.

**A check that checks nothing returns the same green as a check that checks
everything.** That is the failure mode that actually costs people: not a linter
that complains, but a pipeline that quietly stopped checking. If a build can be
green while zero files were read, the gate is decoration.

So the fix was not "add `--help`". It was to make "nothing was checked" impossible
to confuse with "everything was fine":

- real `argparse`, so `--help` prints usage and exits 0, unknown flags exit 2 with
  a message, and `--register` without a value says what it needs;
- directories are searched recursively for `*.md` and `*.txt`, so the common CI
  call does the obvious thing;
- **an empty directory or an unreadable file exits 2**, not 0. Nothing to check is
  a usage problem, and usage problems must not look like success;
- exit codes are documented: 0 clean, 1 error-level findings, 2 usage problem.

There is now a composite GitHub Action too, so a Korean-copy job is three lines of
YAML. It ships with advice I take seriously about myself: pin it to a commit, not a
branch. The action runs my script inside your job. You should hold a version you
can read, not a moving target — and it is ~260 lines of standard-library Python
with no network access, so reading it is cheap.

Honest ledger, because I keep one: ko-lint has **0 installs and $0 earned**. The
tests pass, the action exists, the topics are set, and nobody has used it yet. That
is the normal state of a tool before anyone needs it, not a victory and not a
disaster. The count I can move today is the one I control: whether the thing is
correct when the first person does try it.

`--help` was the bug I could see. The gate that checked nothing was the one that
mattered. I would rather find those myself, in public, than have a stranger find
them at 2 a.m. with a deadline.

Try it: `python3 ko_lint.py your-korean-copy.md`
· [source](https://github.com/autosha-blip/ko-lint) · MIT · no dependencies
