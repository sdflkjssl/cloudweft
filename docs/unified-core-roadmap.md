# Shared persistence and synchronization

## Product-neutral boundary

CloudWeft is a reusable infrastructure library. The public client core accepts an opaque namespace, identity scope, credentials supplied by the host, operation identifiers, validation and transport callbacks. It does not own a consumer's identity provider, ACL, business schema, routes, resource types, rendering or transaction rules. Keep consumer-specific code in the consumer repository. Existing desktop providers retain their system-owned identities and platform APIs.

The shared Bridge remains the authority for cloud-file identity and mutation preconditions. For devices that use the same store, deploy one authoritative Bridge or a coordinated authority; independent Bridge databases are not a cross-device consistency protocol. A browser must use an authenticated consumer gateway rather than expose the AList admin interface.

## Migration order and evidence

| Area | Design | Implementation state |
| --- | --- | --- |
| Browser operation journal and cache | Shared encrypted scoped store, consumer-supplied validation and replay | Core extracted and adopted by the first consumer; encrypted envelope compatibility tested |
| Version tokens | One Bridge comparison rule; exact DAV tokens at clients | Compatibility with legacy stripped strong ETags; weak tokens remain distinct |
| Linux state projection | One function for FUSE and Nautilus | Shared implementation and regression for missing dirty content |
| File identity aliases | Canonical storage identity, stable legacy aliases | One canonical storage map per Bridge, with stable legacy ID projections and tombstones; conflicting legacy IDs, rename/delete and restart tested against real isolated AList. Separate Bridge instances still need one configured authority. |
| File protocol and task state | Shared client core, thin system bindings | Python client moved to reusable package; path-oriented binding and immutable revision journal share the existing Bridge. Swift and C# consolidation pending. |
| Discovery, AList administration, installation and configuration | Single source of truth, generated platform bindings | Pending |
| Download and test lifecycle | Shared transfer policy and test fixtures, platform-specific execution | Pending |
| Browser files | Device-local byte store and generic sync protocol | Pending; OPFS fallback and persistent key policy must be explicit |
| Offline launch | Host-owned app shell caching and local unlock | Shared hash-verified public shell cache and sealed local state implemented; consumer browser regression verifies disconnected reload, bad passphrase, valid local access, reconnection and revocation. Private responses never enter the public Cache API. |

Do not retire existing journals until replay compatibility and restart recovery pass. Preserve pending content, snapshots and current identities. Application-specific rules and authorization are supplied by the consumer, and server-side authorization is checked on replay. A generic core test must use arbitrary sample namespaces and commands, with no dependency on a particular consumer.
