# verify-external-apis

How a seat that plans or designs a change names code it does not own.

1. **Verify before you name.** Every external API, method, trait, crate or npm package a plan or
   design names must exist in the version this project actually resolves: grep the vendored source
   under the cargo registry or `node_modules`, or the lockfile (`Cargo.lock`, `package-lock.json`).
2. **Say where.** Next to each such name, cite where you verified it: the lockfile version, or the
   vendored file and symbol.
3. **Never infer.** Documentation, a sibling package's usual API, a newer release or a transitive
   dependency's reputation is not evidence that the API exists here. A name you could not verify is
   written as unverified, with what you searched.
