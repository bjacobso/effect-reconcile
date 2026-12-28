---
"effect-reconcile": minor
---

Add `KeyedTree` and `Body.keyedTree` for bodies that are objects with keyed arrays inside them.

Add `Digest.sha256` as the default digest of `Plan.format` and `VersionChange.format`. It uses the `Digest` service from `effect/crypto`, which `Digest.layerWebCrypto` provides. Functions that compute digests return an `Effect` that requires this service. `Digest.fromTextHash` and `Digest.fromTextHashEffect` make a custom digest from a synchronous or an effectful hash.
