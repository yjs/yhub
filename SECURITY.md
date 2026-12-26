# Security policy

## Reporting a vulnerability

Please report a vulnerability privately - never in a public issue, pull request or
discussion.

* **Preferred: [GitHub private vulnerability reporting](https://github.com/yjs/yhub/security/advisories/new)**
  (the repository's *Security* tab → *Report a vulnerability*). The report, our answers and the
  fix stay private until we publish the advisory together.
* If you cannot use GitHub, send an email to the maintainer: `kevin.jahns at
protonmail.com`.

Please include what you can of:

* the `@y/hub` version or commit, and the Node and Redis/Valkey versions;
* the relevant configuration: `redis.mode` (single node, cluster, sentinel), whether the auth
  plugin is built with `createAuthPlugin`, CORS settings, custom endpoints involved;
* the steps to reproduce, ideally as a script or a test in the style of `tests/`;
* the impact: what an attacker gains, and which property of the
  [threat model](THREAT_MODEL.md#8-security-properties) it breaks.

## What counts as a vulnerability

[THREAT_MODEL.md](THREAT_MODEL.md) says what yhub defends, against whom, and under which
preconditions; its [section 11](THREAT_MODEL.md#11-what-counts-as-a-vulnerability) is the rule we
triage by. In short, a vulnerability lets someone on the public HTTP/WebSocket surface go beyond
what the auth plugin granted, act cross-site in a visitor's session, forge who wrote something,
read what was hard-deleted, learn secrets, or take the hub down with disproportionately little
effort.

Usually **not** a vulnerability in yhub, with the reason in the threat model:

* the open demo configuration of `bin/conf.js` and the standalone Docker image, which are for
  evaluation only (T-02);
* an auth plugin or custom endpoint that grants too much - that is integrator code (T-01, T-25);
* anything that needs access to Redis, PostgreSQL or S3, or to a yhub process (T-23, T-24);
* what a collaborator with write access does to a document's content (T-06), and spoofed
  awareness fields or custom attributions (T-07, T-08);
* exhaustion by volume: many connections, documents or allowed updates - rate limits belong to
  the proxy (N-01);
* missing TLS: yhub expects a proxy to terminate it (T-04).

The known gaps in [section 13](THREAT_MODEL.md#13-known-gaps-and-residual-risks) are still
welcome, especially with a fix or a sharper exploit, but are likely duplicates.

## What happens next

We answer in the advisory (or by email), confirm or decline the report with the reason, and
agree on a severity using the
[calibration of the threat model](THREAT_MODEL.md#12-severity-calibration). A fix is prepared in
the advisory's private fork, released, and the advisory is then published, with credit to you
unless you prefer otherwise. Please do not disclose the issue before that, or before a date we
agreed on.

## Supported versions

yhub is in its 0.x series. Security fixes are made on `master` and released as a patch of the
latest minor version; older minor versions are not patched. The upgrade notes of every release
are in the [CHANGELOG](CHANGELOG.md).

## Hardening a deployment

What yhub relies on the deployer for - TLS, a private network for the stores, body and rate
limits at the proxy, the auth plugin's duties, the handling of presence data - is listed in
[section 10 of the threat model](THREAT_MODEL.md#10-deployer-and-integrator-responsibilities) and
in [DEPLOYMENj.md](DEPLOYMENT.md).
