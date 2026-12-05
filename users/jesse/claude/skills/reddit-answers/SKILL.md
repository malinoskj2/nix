---
name: reddit-answers
description: Ask Reddit Answers (reddit.com's AI search) an opinion or experience question and get a summarised answer with cited Reddit threads, signed out over plain HTTP. Use for "what do people think of X", "is X worth it", recommendations and real-world experience; fall back to last30days or web search when it fails.
---

# Reddit Answers

`reddit-answers` asks Reddit Answers, the "Ask" feature in reddit.com's search
bar, and prints its answer. Each claim carries an inline citation with the
subreddit and the quoted comment's URL. The threads the answer was generated
from follow, then Reddit's suggested follow-up questions.

```sh
reddit-answers "is the framework laptop 13 good for linux"
reddit-answers --json "best budget mechanical keyboard for programming"
```

`--json` prints `answer`, `citations` (quote, url, subreddit), `threads` (id,
title, subreddit, url, score, comments), `followUps`, `quota`, `warnings` and
the raw final `state`. `--timeout SECONDS` bounds the call (default 120).

## When to use it

Use it for opinion and experience questions, where what Redditors say is the
point: product and tool comparisons, "is X worth it", recommendations, common
problems and fixes people report. Don't use it for facts that need an
authoritative source, current news, or anything you would cite as fact without
checking. It summarises Reddit comments, which can be wrong.

Make a few calls per task at most. Ask one well-formed question, not many
variants. The CLI waits until at least 10 seconds have passed since its
previous call, so batches are slow on purpose.

Report the answer as what Redditors say, with the thread links. Open a cited
thread when a claim matters; don't present the summary as verified.

## How it works and how it breaks

It uses Reddit's private web endpoints, not a public API, so it can break or
be blocked without notice. Each call starts a fresh anonymous session: it
solves reddit.com's JavaScript check, gets a short-lived anonymous token, asks
the question and looks up the cited threads' titles. It stores no cookies or
tokens, and never prints them. The only state kept is the time of the last
call, used for pacing.

On failure it exits 1 (2 for bad arguments). It names the kind of failure
(`challenge`, `blocked`, `rate_limited`, `quota`, `changed`, `answer_error`,
`network` or `timeout`), and with `--json` prints it as `error.kind`. Don't
retry in a loop. Fall back to keyword search:
`last30days --search reddit "<topic>"`, a web search with `site:reddit.com`, or
the `https://www.reddit.com/search/?q=` URL it prints. `changed` or `challenge`
means the client needs updating; say so in your report.

A warning that thread titles couldn't be looked up still leaves a usable
answer, with threads listed by ID and a `reddit.com/comments/<id>/` link.
