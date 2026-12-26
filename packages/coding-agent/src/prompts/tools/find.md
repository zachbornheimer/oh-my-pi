<<<<<<< HEAD
Search files three ways; the arguments select the engine:

- `pattern`: exact regex over file contents. Optional `glob` limits filenames, `path` scopes roots; `case`, `gitignore`, and `skip` page the exact results. Several terms belong in one alternation. Content results are complete for the reported scope.
- `glob` alone or `path` alone: exact file/directory names, including directory listings. `hidden`, `gitignore`, and `limit` apply. Bare `*.ts` searches any depth; `dir/*.ts` searches only that directory.
- `query` (+ `grep_keywords`, `path`): describe behavior to get judged files and line ranges. Requires a judge model; can miss and takes seconds. Use likely literal terms for `grep_keywords`, or `[]` when unsure. A timeout falls back to bounded literal keyword matches, explicitly marked unjudged.

When both `pattern` and `query` are supplied, exact content search takes precedence and reports the unused query. Other arguments not applicable to the selected mode are reported. `;` separates roots and glob patterns; `!glob` excludes paths. Scope roots first. Use exact search for known symbols/strings and names search for known filenames.
=======
Describe behavior, get implementing files and line ranges. Use only when you have no name or literal to search; known strings/regex/symbols → `grep`, names → `glob`.
`query`: plain language, not regex; quoted phrases match whole. `grep_keywords`: likely verbatim terms, `[]` if unsure.
`path`: one directory or file, host path or internal URL (omp://, omp://<file>.md, skill://<name>, local://…); omitted = workspace root. Scope known subsystem; batch related questions. Searches live files, no index; no :start-end selector (judges whole files).
Hits strongest first: `path:start-end score snippet` (workspace-relative, or URL under URL scope); read returned ranges. Scores: absolute comparable 0–1 probability; below ~0.4 = weak evidence, so widen query or use `grep` before concluding absence.
>>>>>>> 5532d40c6141e783199aef4ac0666fe1f3b5b45f
