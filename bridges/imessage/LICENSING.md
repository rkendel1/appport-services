# Licensing of the iMessage bridge

Reviewed 2026-12-24 against [ehmo/imsg](https://github.com/ehmo/imsg) at `0237ff11eda6a3beee769108c93f91bb7b6a79e1` (v0.1.1). This records what the texts say and what we decided. It is not legal advice; have counsel read it before you distribute a binary or sell a service built on it.

## Decision

- **The bridge is a separate program under imsg's license** (`LICENSE`, MITNC-1.0, copied verbatim because that license requires it). `@appport/imessage` and everything else in AppPort stay under Apache-2.0. They talk to it over a socket, contain none of imsg and do not depend on it.
- **imsg is a dependency at one pinned commit.** It is not vendored, forked or patched.
- **We publish the bridge's source only.** Whoever runs it builds it. No npm package contains it.

`src/seal.rs`, `look_up` in `src/lib.rs` and the upload in `src/transfer.rs` were written here, but follow the shape of imsg's `open_incoming_payload`, id-query and `upload_attachment` code closely enough that we treat them as portions of imsg. That is why the whole directory, not only the binary, is under its license.

## What imsg's license says

| Question | Answer | Where |
|---|---|---|
| Use, modification, redistribution, sale | Allowed to everyone but an "Excluded Party" | preamble |
| Conditions | Keep the copyright notice, the permission notice and Section 2 in copies and substantial portions. Redistribution and derivative works stay subject to Section 2 | §1 |
| Who is excluded | Anthropic, PBC, its affiliates, those acting for them, and their models and services "to the extent operating for the benefit of" Anthropic | §2(a) |
| Using such tools as a licensee | Not restricted for "independent third-party licensees" using "their own chosen tools or services for their own non-Anthropic purposes" | §2(c) |
| Passing it on | Not knowingly to an Excluded Party. Public hosting is fine | §2(c) |
| Breach | Ends the license by itself; reinstated when an unintentional breach is cured within 30 days of notice | §2(d) |

Consequences:

- Commercial use and deployment are allowed. It is not an OSI-approved or permissive license, because it excludes a party: company policies and license scanners that accept only such licenses will flag it.
- The bridge cannot be relicensed as Apache-2.0. A customer who receives it receives Section 2 with it, and it cannot be provided to Anthropic or its affiliates.
- §2(c) gives Anthropic no right to retain or train on the Work. If you work on this directory with one of its tools, check that your data settings agree with that.

## Dependencies

161 packages from crates.io are used to build it on Linux x86-64, 137 of them linked into it (`Cargo.lock` lists more for other systems). None is copyleft. Attachments added one of them, `md-5` (MIT or Apache-2.0).

| License | Packages |
|---|---|
| MIT and/or Apache-2.0, or a choice that includes one of them | 133 |
| Unicode-3.0 | 18 |
| Apache-2.0 only (`prost` and its parts) or with ISC (`ring`) | 5 |
| ISC, BSD-3-Clause, CDLA-Permissive-2.0 (`webpki-roots`) | 5 |

imsg's own `NOTICE` names two more sources:

- Code and tables ported from [fenleon/open-madrid](https://github.com/fenleon/open-madrid) under Apache-2.0. imsg does not include that license's text.
- Apple's root and escrow certificates, extracted from macOS.

**Before you distribute a binary**, put with it: this `LICENSE`, imsg's `NOTICE`, the Apache-2.0 text, and the notices of the packages above.

## Risks no license settles

- **Provenance.** The ported tables reproduce the behaviour of Apple's obfuscated activation and provisioning code. That open-madrid had the right to license them is its claim; we have not verified it. Reverse engineering for interoperability is treated differently from country to country.
- **Apple's terms.** Apple publishes no iMessage API and has not approved this. It can refuse the device, block the account or change the protocol, at any time and without appeal.
- **One maintainer.** imsg is young. The pinned commit keeps building whatever happens upstream as long as it can be fetched. Keep your own clone if you depend on it.
