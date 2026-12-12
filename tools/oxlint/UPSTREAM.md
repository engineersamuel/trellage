# anti-slop

Vendored from <https://github.com/k-mistele/anti-slop> at
`82550e3682368fc31b4490c3891f6c6c8e07436c`, using its
`skills/install-anti-slop/scripts/install.mjs --jev` installer.

`anti-slop/` contains the shipped rules plus the upstream MIT license.
The only rule-source change removes a trailing blank line from
`effect/rules/no-service-parameters.ts` for the repository whitespace gate.
Keep its nested license and attribution files. `oxlint-plugin-jev/` is the
upstream prebuilt third-party package; its own `UPSTREAM.md` identifies its source.
It is not a first-party application build.
It is a workspace dependency so Bun links the package directory without making
hard links from its source files into the install cache.
Source packages retain its third-party `dist`. Runtime-only installs exclude
this development workspace and do not need its model dependencies.

`config.mjs` and `jev.mjs` are Trellage-owned adapters. They combine the core,
Effect and Fowler AST rules, and batch the Jev questions into one plugin. The
free configuration never registers a model-backed plugin. No runtime download
or installation is needed.
