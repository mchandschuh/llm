---
title: "Library API: the variant digests of a named request without parameter values"
priority: medium
authoredBy: sdlc-planner WI-0016
fromRepository: langgraph-exec
---


## Observed need

langgraph-exec WI-0016 (Workflow digest that covers every document and every resolved llm variant) computes a digest of a workflow when it is loaded, offline. For each `llm.request` component the digest must hold the resolved variant digest, so that an edited prompt changes it. At load no parameter value exists yet: the parameters of the request are the inputs of the component at run time.

llm offers no way to get that digest. Read and tried on `master` at dfd5185 on 2026-12-25, with a request bundle that has one required parameter and no variants file:

- The package root exports `variantDigest(inputs)` and `VARIANT_SCHEMA` only. `resolveRequestVariant` and `resolveVariantDigest` (`src/request.ts`) are not exported.
- `resolveRequestVariant` without parameters rejects with `CONFIGURATION_INVALID`, "must have required property 'text'". `llm req <name> --dry-run` calls the same function. `completeRequest` without parameters rejects the same way, and its run record has no `variant`.
- `resolveVariantDigest` needs no parameters, but rejects for a request without a variants file ("the request declares no variants"), and takes no model or thinking level of the caller.

So exporting one of the two functions as it is would not be enough. If a consumer read the request directory and called `variantDigest` itself, there would be a second definition of what a variant is.

Two open work items of langgraph-exec wait for WI-0016: WI-0017 (run records) and WI-0022 (resume).

## Required behavior

- A root export takes the request name and, with the meaning they have in `completeRequest`, the requests directory, the variant and the settings of the caller, and gives the digest of the variant that such a call uses.
- It needs no parameter values, runs no parameter validation function, creates and calls no provider, and appends no run record.
- It works for a request with a variants file and for one without.
- The digest equals the `variant.digest` that the run record of a `completeRequest` call with the same options holds.
- For a request whose `split` policy draws the variant, and without an explicit variant, it draws nothing: it gives the name, the digest and the weight of every variant the policy can select.
- A request that cannot be resolved (not found, an invalid variants file, an undeclared variant) rejects with the error `completeRequest` gives for it.

## Scope limits

- No change to how a variant digest is computed, to the variant schemas, or to `llm req --dry-run`.
- No agent variants; WI-0072 covers named agents.
- Coordinate with WI-0069 (active), whose branch adds the retry and correction limits to the hashed inputs: the export must include whatever a run hashes.
- langgraph-exec installs a published release, so it can use the export only once a release holds it.

Guidelines: this falls under SCOPE-10 (using llm from other programs: the library API) and serves SCOPE-5 (every variant keeps its identity).
