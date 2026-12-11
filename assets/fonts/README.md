# Bundled document fonts

These fonts are embedded into every PDF the document generator produces
(`services/documentGeneratorService.js`, via `config/documentDesign.js`). They
are committed to the repository and **must ship with the deploy** — the
generator resolves them by path at render time, so a missing file throws when a
document is generated, not at build time. Do not add `assets/` or `*.ttf` to
`.gitignore`.

All three families are licensed under the **SIL Open Font License 1.1**, which
permits embedding in documents (including commercial use) and bundling/
redistribution. The full license text for each family is in this directory.

| Family           | Files                                                                               | License    | Source (variable font, instanced to static weights) |
| ---------------- | ----------------------------------------------------------------------------------- | ---------- | ---------------------------------------------------- |
| Source Serif 4   | `SourceSerif4-Regular.ttf`, `-SemiBold.ttf`, `-Bold.ttf`, `-Italic.ttf`             | SIL OFL 1.1 | google/fonts `ofl/sourceserif4` (opsz 20)            |
| Archivo          | `Archivo-Medium.ttf`, `-SemiBold.ttf`, `-Bold.ttf`, `-ExtraBold.ttf`                | SIL OFL 1.1 | google/fonts `ofl/archivo` (wdth 100)                |
| JetBrains Mono   | `JetBrainsMono-Regular.ttf`, `-Bold.ttf`                                            | SIL OFL 1.1 | google/fonts `ofl/jetbrainsmono`                     |

### Why static instances

The upstream files are variable fonts. PDFKit (fontkit) can embed a variable
font but only ever renders its *default* instance, so distinct weights would
not render. Each file here is a single static weight produced with
`fonttools varLib.instancer` pinning the weight (and optical-size / width)
axis — a derivative work that remains under the OFL (license text shipped
alongside).

### Roles (see `config/documentDesign.js`)

- **Source Serif 4** — legal body prose.
- **Archivo** — labels, metadata, headings (uppercase + letter-spacing).
- **JetBrains Mono** — document IDs, figures, tabular numbers.
