# Security policy

Muxen runs FFmpeg over media that often comes from people you don't control:
uploads, downloads, files picked on a phone. We treat bugs that let such media
hurt the host process as security issues.

## Reporting a vulnerability

Report it privately through GitHub:
**[Report a vulnerability](https://github.com/the-haus/muxen/security/advisories/new)**
(the Security tab → "Report a vulnerability"). Please don't open a public
issue, discussion or pull request for it.

Include, if you can:

- the package and version (`@muxen/muxen`, `@muxen/node`, `@muxen/web`,
  `@muxen/react-native`), the engine and the platform;
- the `capabilities()` output;
- a file that triggers the problem and the call that reads it;
- what happens: crash, sanitizer report, hang, memory growth.

We aim to reply within a week, keep you updated while we fix it, and credit
you in the advisory unless you'd rather not be credited.

## What counts

In scope: problems reachable by giving Muxen crafted input (a media file, a
stream, or a URL Muxen reads) through its public API, such as:

- memory-safety bugs: out-of-bounds reads or writes, use-after-free, double
  free, in the core, the bindings, or the FFmpeg build we ship;
- crashes of the host process (Node.js, the browser tab or worker, the app);
- unbounded memory or CPU use, or hangs, from a small input;
- reading or writing files outside what the call was given;
- escaping the WebAssembly sandbox's intended limits, or leaking data between
  jobs.

Out of scope:

- bugs that need the attacker to control your code or options (for example,
  passing hostile filter strings you built from user input yourself);
- an ordinary error (a rejected promise with a clear error) on bad input,
  which is the intended behavior;
- vulnerabilities in FFmpeg itself that don't affect Muxen's build or API.
  Report those upstream to FFmpeg; tell us too if a Muxen release ships the
  affected code.

## Supported versions

Muxen is before 1.0. Only the latest release gets security fixes; upgrade to
it to get them.

| Version        | Supported |
| -------------- | --------- |
| latest 0.x     | yes       |
| older releases | no        |
