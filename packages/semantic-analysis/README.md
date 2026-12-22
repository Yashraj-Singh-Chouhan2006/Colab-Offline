# `@offlinemesh/semantic-analysis`

Deterministic, in-memory AST, symbol, and cross-file dependency analysis for OfflineMesh using the TypeScript Compiler API.

## Capabilities

- **AST & Syntax Diagnostics (`src/ast/`)**: `parseSourceFile()` extracts syntax diagnostics, function/class/variable/interface/type/enum declarations, parameter & return-type signatures, class members, deterministic declaration/member content hashes (`contentHash`), imports, exports, and identifier/call-site references for `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`.
- **Dependency Graph (`src/dependency-graph/`)**: `DependencyGraph` and `buildDependencyGraph()` construct deterministic file-level and symbol-level dependency edges with relative module resolution.
- **Cross-File Symbol Analysis (`src/symbols/`)**: `analyzeProjectSemantics()` detects broken relative imports, missing exports, and call-site arity mismatches across project files.
- **Three-Way Semantic Diff (`src/semantic-diff/`)**: `analyzeThreeWaySemantics()` compares `base`, `local`, and `remote` ASTs to flag concurrent signature changes, rename-vs-caller conflicts, signature-vs-caller arity mismatches or concurrent caller edits, same-symbol non-overlapping edits (`concurrent_symbol_edit`), symbol/class-member delete-vs-modify, differing import modifications, export removal vs declaration modification, and syntax errors. Class changes are compared per member so independent method edits are not conflated.
- **Confirmed vs possible findings**: each `SemanticConflictFinding` carries `confirmed` and `uncertain`. Deterministic parser/arity/delete/rename/export findings set `confirmed: true`; heuristic advisories (same-symbol edits, differing import bindings, compatible-arity signature changes with concurrently edited callers, dynamic constructs, unsupported languages) set `confirmed: false`, `uncertain: true`.
- **Language Analyzer (`src/parsers/`)**: `TypeScriptLanguageAnalyzer` implements `LanguageAnalyzer` for JS/TS without filesystem side effects.

## Tree-sitter vs TypeScript Compiler API

Tree-sitter is **not** bundled in this package; the TypeScript Compiler API (`ts.createSourceFile`) is used directly because it provides deterministic, zero-I/O JS/TS parsing with full declaration/signature/import/export semantics. Tree-sitter would only be introduced via `LanguageAnalyzer` if non-JS/TS languages or incremental editor-buffer parsing are added later.

## Limitations

- Only JavaScript and TypeScript are semantically analyzed. Non-JS/TS files return `supported: false` with an explicit limitation note.
- External package imports (non-relative specifiers) are not resolved against `node_modules`.
- Dynamic constructs (`eval()`, dynamic `import()`, non-literal `require()`) are explicitly flagged as `uncertain: true`.
- Only top-level declarations and class members (methods/properties/constructors/accessors) are indexed; nested functions, local variables, destructuring targets, decorators, JSX component semantics, control-flow/data-flow conflicts, and runtime type/behaviour compatibility are not modelled.
- Analysis is syntactic (TypeScript Compiler API `createSourceFile`) without full type-checking, tsconfig path mapping, or cross-file type inference; findings are heuristics and must not be treated as proof of semantic correctness.
- Decision: Tree-sitter is not bundled; see the section above.
