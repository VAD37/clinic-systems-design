# <service> — Status: CURRENT (verified YYYY-MM-DD)

<!--
Service-doc standard (resilience-roadmap Task A.6). Modeled on healthcheck.md /
vietmis-http.md — the two docs the 2026-07 review graded clean. Every service doc
carries these sections, in this order. Extra sections are allowed after them; the
mandatory ones may not be skipped. Delete these comments in real docs.

Rules:
- Every factual claim verified against source at the stamped date; anchor with
  file:line where a line number is load-bearing.
- Update the stamp ONLY when the whole doc was re-verified, not on drive-by edits.
- "Status" values come from docs/README.md's badge vocabulary.
-->

## PURPOSE

<!-- 2 sentences max: what this service is, and what breaks for patients/operators
if it dies. -->

## MUST / MUST NOT

<!-- Invariants and forbidden imports/behaviors, as bullet points. These are the
things a well-meaning refactor is most likely to break. -->

## LOGIC

<!-- Numbered list of the ACTUAL flow, in execution order, each step anchored
file:line (or file:function). Cover boot, the main loop/handler, and error paths
that change behavior. -->

## DATA IN / OUT

<!-- Per boundary: the named type that crosses it and where it is defined
(shared/schema.ts unless noted), plus DB tables read/written. -->

## RUN ALONE

<!-- The exact command(s) that run this service in isolation today, with the
minimal env needed. If it cannot run alone, say so and give the closest thing. -->

## HEALTHY RUN LOOKS LIKE

<!-- Concretely: which log lines (roughly N of them), which scheduler_run_log /
DB rows appear, which tables are touched, and the expected duration range.
An operator should be able to compare a real run against this section. -->

## VALIDATE

<!-- Dev: the vitest project + exact command. Prod: the one check that proves the
service is currently working (query, endpoint, or verification.md step). -->
