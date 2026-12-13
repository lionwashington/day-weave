# Knowledge-base structural checks

`ka doctor` checks the enabled retrieval service's readiness. It does not
scan Markdown or report lint counts. Use the separate, local `ka kb lint`
command on a KB-enabled installation. It needs the KB core CLI bundle,
not a running model, embeddings or a network connection.

```bash
ka kb lint
ka kb lint --json
ka kb lint --kb ./example-kb --json
```

An explicit `--kb PATH` selects the KB root. Otherwise the command reads
`knowledge_base_path` from the selected configuration (override with
`--config PATH`). Reports include private paths, file names and link text;
keep raw output out of public logs.

## What the report means

- Broken wikilinks in topics and the index are errors; broken links in
  conversation logs are warnings. Targets can span topics, conversations
  and raw notes.
- Orphan topics and missing catalog entries are warnings. A minimal index
  is not treated as a complete topic catalog.
- The frontmatter check reports parse errors and problematic metadata.
- Raw linkage checks cover dangling references and missing back-references.
  An undistilled raw note is reported separately as a backlog warning.

Exit 0 means no warnings or errors (informational findings may remain);
1 means warnings without errors; 2 means errors or an invalid invocation
or configuration. Inspect stderr if no report is available. JSON includes
`counts`, `byCheck`, `findings`, `indexStyle` and `exitCode`.

## Repair scope

Read-only by default. After reviewing the report, `ka kb lint --fix`
regenerates only a catalog-style `INDEX.md` and reports the resulting findings.
It skips a minimal or absent index. It cannot rewrite notes, infer provenance,
run semantic checks or perform distillation. Review content changes separately.

No periodic lint or notification is implied. See the [CLI manual](../KA_CLI_USAGE.md)
for explicit scheduling and the [reference](../CLI_REFERENCE.md) for supported flags.
