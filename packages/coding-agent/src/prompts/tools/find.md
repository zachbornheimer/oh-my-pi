Search files three ways; the arguments select the engine:

- `pattern`: exact regex over file contents. Optional `glob` limits filenames, `path` scopes roots; `case`, `gitignore`, and `skip` page the exact results. Several terms belong in one alternation. Content results are complete for the reported scope.
- `glob` alone or `path` alone: exact file/directory names, including directory listings. `hidden`, `gitignore`, and `limit` apply. Bare `*.ts` searches any depth; `dir/*.ts` searches only that directory.
- `query` (+ `grep_keywords`, `path`): describe behavior to get judged files and line ranges. Requires a judge model; can miss and takes seconds. Use likely literal terms for `grep_keywords`, or `[]` when unsure. A timeout falls back to bounded literal keyword matches, explicitly marked unjudged.

When both `pattern` and `query` are supplied, exact content search takes precedence and reports the unused query. Other arguments not applicable to the selected mode are reported. `;` separates roots and glob patterns; `!glob` excludes paths. Scope roots first. Use exact search for known symbols/strings and names search for known filenames.
