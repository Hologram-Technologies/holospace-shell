# An app made before the Lean toolchain moved

The browser test of the whole edit loop opens this app, edits it in Prism IDE, and runs the build.

`app.holo` is the registry's "Template contract" exactly as published at https://casey-allard.github.io/prism-app/app.holo (v4, 28,472 bytes, SHA-256 `95ec4c734f100399ece52eb99e5cd4e36adbfe1ef8007f44f8ae257c7e83c370`).

`model/` is that app's model: the `app/` tree of https://github.com/casey-allard/prism-app at commit `89c4c27f748c`, with `project.json` added so the holospace can list it beside the holo.

It pins `leanprover/lean4:v4.32.1`, the toolchain before LexLean moved to 4.32.2. That is the point of the fixture: LexLean refuses it with LLC0101 until the IDE moves it to the pinned toolchain.

The bytes are The UOR Foundation's Prism template, licensed MIT or Apache-2.0.
