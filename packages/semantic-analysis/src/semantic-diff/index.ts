import {
  DeclarationInfo,
  IdentifierReference,
  ImportInfo,
  MemberSignatureInfo,
  ParsedFileAnalysis,
} from '../ast/index.js';

export interface RenamedSymbol {
  oldName: string;
  newName: string;
  kind: DeclarationInfo['kind'];
  branch: 'local' | 'remote';
  startLine: number;
  endLine: number;
}

export interface SignatureChange {
  name: string;
  kind: DeclarationInfo['kind'];
  branch: 'local' | 'remote';
  baseSignature: string;
  updatedSignature: string;
  startLine: number;
  endLine: number;
}

export interface DeclarationChange {
  name: string;
  kind: DeclarationInfo['kind'];
  branch: 'local' | 'remote';
  startLine: number;
  endLine: number;
  signatureChanged: boolean;
  /** True when the declaration signature or body/initializer text changed. */
  contentChanged: boolean;
}

export interface ImportChange {
  moduleSpecifier: string;
  changeType: 'added' | 'removed' | 'modified';
  branch: 'local' | 'remote';
  startLine: number;
  endLine: number;
}

export interface SemanticConflictFinding {
  kind:
    | 'concurrent_declaration_edit'
    | 'concurrent_symbol_edit'
    | 'signature_vs_caller'
    | 'rename_vs_caller'
    | 'delete_vs_modify'
    | 'import_export_inconsistency'
    | 'class_signature_conflict'
    | 'syntax_error'
    | 'uncertain_construct';
  severity: 'error' | 'warning' | 'info';
  message: string;
  symbolName?: string;
  affectedLines: number[];
  uncertain: boolean;
  /**
   * True for deterministic AST/parser-confirmed findings.
   * False for heuristic possible-semantic-risk advisories that require human review.
   */
  confirmed: boolean;
}

export interface TwoWaySemanticDiff {
  addedDeclarations: DeclarationInfo[];
  removedDeclarations: DeclarationInfo[];
  changedDeclarations: DeclarationChange[];
  renamedSymbols: RenamedSymbol[];
  signatureChanges: SignatureChange[];
  importChanges: ImportChange[];
  removedExports: string[];
  addedExports: string[];
}

function sameDeclarationContent(a: DeclarationInfo, b: DeclarationInfo): boolean {
  if (a.signature !== b.signature) return false;
  if (a.contentHash !== undefined && b.contentHash !== undefined) {
    return a.contentHash === b.contentHash;
  }
  return true;
}

function sameMemberSignature(a: MemberSignatureInfo, b: MemberSignatureInfo): boolean {
  if (a.signature !== b.signature) return false;
  if (a.contentHash !== undefined && b.contentHash !== undefined) {
    return a.contentHash === b.contentHash;
  }
  return true;
}

function importBindingSignature(imp: ImportInfo): string {
  return JSON.stringify({
    namedImports: [...imp.namedImports].sort((a, b) =>
      `${a.name}:${a.alias ?? ''}`.localeCompare(`${b.name}:${b.alias ?? ''}`),
    ),
    defaultImport: imp.defaultImport ?? null,
    namespaceImport: imp.namespaceImport ?? null,
    isTypeOnly: imp.isTypeOnly,
    isSideEffectOnly: imp.isSideEffectOnly,
  });
}

function importSignaturesForSpecifier(ast: ParsedFileAnalysis, specifier: string): string[] {
  return ast.imports
    .filter((imp) => imp.moduleSpecifier === specifier)
    .map(importBindingSignature)
    .sort();
}

function declarationIndex(declarations: DeclarationInfo[]): Map<string, DeclarationInfo> {
  const counts = new Map<string, number>();
  const index = new Map<string, DeclarationInfo>();
  for (const decl of declarations) {
    const base = `${decl.kind}:${decl.name}`;
    const occurrence = counts.get(base) ?? 0;
    counts.set(base, occurrence + 1);
    index.set(`${base}#${occurrence}`, decl);
  }
  return index;
}

function memberIndex(members: MemberSignatureInfo[]): Map<string, MemberSignatureInfo> {
  const counts = new Map<string, number>();
  const index = new Map<string, MemberSignatureInfo>();
  for (const member of members) {
    const base = `${member.kind}:${member.isStatic ? 'static' : 'instance'}:${member.name}`;
    const occurrence = counts.get(base) ?? 0;
    counts.set(base, occurrence + 1);
    index.set(`${base}#${occurrence}`, member);
  }
  return index;
}

function normalizeSignatureForRename(signature: string, name: string): string {
  return signature.split(name).join('<name>');
}

function diffBranchDeclarations(
  base: ParsedFileAnalysis,
  candidate: ParsedFileAnalysis,
  branch: 'local' | 'remote',
): TwoWaySemanticDiff {
  const baseDeclIndex = declarationIndex(base.declarations);
  const candDeclIndex = declarationIndex(candidate.declarations);

  const addedDeclarations: DeclarationInfo[] = [];
  const removedDeclarations: DeclarationInfo[] = [];
  const changedDeclarations: DeclarationChange[] = [];
  const signatureChanges: SignatureChange[] = [];

  for (const [key, decl] of candDeclIndex) {
    const prev = baseDeclIndex.get(key);
    if (!prev) {
      addedDeclarations.push(decl);
      continue;
    }

    const signatureChanged = prev.signature !== decl.signature;
    const contentChanged = !sameDeclarationContent(prev, decl);
    if (signatureChanged || contentChanged) {
      changedDeclarations.push({
        name: decl.name,
        kind: decl.kind,
        branch,
        startLine: decl.startLine,
        endLine: decl.endLine,
        signatureChanged,
        contentChanged,
      });
    }
    if (signatureChanged) {
      signatureChanges.push({
        name: decl.name,
        kind: decl.kind,
        branch,
        baseSignature: prev.signature,
        updatedSignature: decl.signature,
        startLine: decl.startLine,
        endLine: decl.endLine,
      });
    }
  }

  for (const [key, decl] of baseDeclIndex) {
    if (!candDeclIndex.has(key)) {
      removedDeclarations.push(decl);
    }
  }

  // Heuristic rename detection: a removed and added declaration of the same kind
  // whose signature shape matches after replacing the name, and which either
  // stays near the original location or keeps the same function arity.
  const renamedSymbols: RenamedSymbol[] = [];
  const matchedAdded = new Set<string>();
  for (const rem of removedDeclarations) {
    const match = addedDeclarations.find((add) => {
      if (matchedAdded.has(add.name) || add.kind !== rem.kind) return false;
      const shapeSame =
        normalizeSignatureForRename(rem.signature, rem.name) ===
        normalizeSignatureForRename(add.signature, add.name);
      if (!shapeSame) return false;
      const nearPosition = Math.abs(rem.startLine - add.startLine) <= 5;
      const sameArity =
        rem.parameters !== undefined &&
        add.parameters !== undefined &&
        rem.parameters.length === add.parameters.length;
      return nearPosition || sameArity;
    });
    if (match) {
      matchedAdded.add(match.name);
      renamedSymbols.push({
        oldName: rem.name,
        newName: match.name,
        kind: rem.kind,
        branch,
        startLine: match.startLine,
        endLine: match.endLine,
      });
    }
  }

  // Import diff grouped by module specifier so multiple imports from the same
  // module (value + type imports, for example) are not overwritten.
  const importSpecs = new Set<string>([
    ...base.imports.map((imp) => imp.moduleSpecifier),
    ...candidate.imports.map((imp) => imp.moduleSpecifier),
  ]);
  const importChanges: ImportChange[] = [];
  for (const spec of importSpecs) {
    const baseSignatures = importSignaturesForSpecifier(base, spec);
    const candSignatures = importSignaturesForSpecifier(candidate, spec);
    if (JSON.stringify(baseSignatures) === JSON.stringify(candSignatures)) continue;
    const changeType: ImportChange['changeType'] =
      baseSignatures.length === 0 ? 'added' : candSignatures.length === 0 ? 'removed' : 'modified';
    const candidateImports = candidate.imports.filter((imp) => imp.moduleSpecifier === spec);
    const baseImports = base.imports.filter((imp) => imp.moduleSpecifier === spec);
    const source = changeType === 'removed' ? baseImports : candidateImports;
    importChanges.push({
      moduleSpecifier: spec,
      changeType,
      branch,
      startLine: Math.min(...source.map((imp) => imp.startLine)),
      endLine: Math.max(...source.map((imp) => imp.endLine)),
    });
  }

  const baseExportNames = new Set(base.exports.map((e) => e.name));
  const candExportNames = new Set(candidate.exports.map((e) => e.name));
  const removedExports = Array.from(baseExportNames).filter((n) => !candExportNames.has(n));
  const addedExports = Array.from(candExportNames).filter((n) => !baseExportNames.has(n));

  return {
    addedDeclarations,
    removedDeclarations,
    changedDeclarations,
    renamedSymbols,
    signatureChanges,
    importChanges,
    removedExports,
    addedExports,
  };
}

function uniqueSortedLines(lines: number[]): number[] {
  return Array.from(new Set(lines.filter((n) => Number.isFinite(n) && n > 0))).sort(
    (a, b) => a - b,
  );
}

function referenceKey(ref: IdentifierReference): string {
  return `${ref.name}@${ref.enclosingDeclaration ?? ''}@${ref.isCallExpression ? 'call' : 'ref'}`;
}

function referencesForName(ast: ParsedFileAnalysis, name: string): IdentifierReference[] {
  return ast.references.filter(
    (ref) => (!ref.isMemberCall && ref.name === name) || ref.memberObject === name,
  );
}

function referenceTouchesChangedCode(
  ref: IdentifierReference,
  diff: TwoWaySemanticDiff,
): boolean {
  const declarations = [
    ...diff.changedDeclarations,
    ...diff.addedDeclarations.map((d) => ({ startLine: d.startLine, endLine: d.endLine })),
  ];
  if (declarations.some((d) => ref.line >= d.startLine && ref.line <= d.endLine)) {
    return true;
  }
  if (ref.enclosingDeclaration) {
    const enclosing = ref.enclosingDeclaration;
    if (diff.changedDeclarations.some((d) => enclosing === d.name || enclosing.startsWith(`${d.name}.`))) {
      return true;
    }
    if (diff.addedDeclarations.some((d) => enclosing === d.name || enclosing.startsWith(`${d.name}.`))) {
      return true;
    }
  }
  return false;
}

/**
 * Determines whether `branch` introduced or modified anything related to
 * `symbolName` relative to base. This prevents local-only refactors from being
 * reported as conflicts merely because the unchanged branch still has base
 * call sites.
 */
function branchTouchedSymbol(
  baseAst: ParsedFileAnalysis,
  branchAst: ParsedFileAnalysis,
  branchDiff: TwoWaySemanticDiff,
  symbolName: string,
): boolean {
  if (branchDiff.changedDeclarations.some((c) => c.name === symbolName)) return true;
  const baseRefs = referencesForName(baseAst, symbolName);
  const branchRefs = referencesForName(branchAst, symbolName);
  if (branchRefs.some((ref) => referenceTouchesChangedCode(ref, branchDiff))) return true;
  if (branchRefs.length > baseRefs.length) {
    const baseKeys = new Set(baseRefs.map(referenceKey));
    if (branchRefs.some((ref) => !baseKeys.has(referenceKey(ref)))) return true;
  }
  return false;
}

function importLocalBindings(ast: ParsedFileAnalysis): Map<string, string> {
  const bindings = new Map<string, string>();
  for (const imp of ast.imports) {
    for (const named of imp.namedImports) {
      bindings.set(named.alias ?? named.name, imp.moduleSpecifier);
    }
    if (imp.defaultImport) bindings.set(imp.defaultImport, imp.moduleSpecifier);
    if (imp.namespaceImport) bindings.set(imp.namespaceImport, imp.moduleSpecifier);
  }
  return bindings;
}

/**
 * Compares base, local, and remote AST analyses for a single file to detect
 * intra-file semantic conflicts, signature/caller mismatches, rename conflicts,
 * same-symbol concurrent edits, symbol delete-vs-modify, and syntax errors.
 *
 * Findings with `confirmed: true` are deterministic AST/arity/parser conflicts.
 * Findings with `confirmed: false` are possible semantic risks for human review.
 */
export function analyzeThreeWaySemantics(params: {
  base: ParsedFileAnalysis;
  local: ParsedFileAnalysis;
  remote: ParsedFileAnalysis;
}): {
  localDiff: TwoWaySemanticDiff;
  remoteDiff: TwoWaySemanticDiff;
  findings: SemanticConflictFinding[];
} {
  const { base, local, remote } = params;
  const localDiff = diffBranchDeclarations(base, local, 'local');
  const remoteDiff = diffBranchDeclarations(base, remote, 'remote');
  const findings: SemanticConflictFinding[] = [];
  const errorSymbols = new Set<string>();

  if (!base.supported || !local.supported || !remote.supported) {
    findings.push({
      kind: 'uncertain_construct',
      severity: 'info',
      message: `Semantic analysis is not supported for language "${base.language}" (${base.filePath}); relying on text-level diff.`,
      affectedLines: [],
      uncertain: true,
      confirmed: false,
    });
    return { localDiff, remoteDiff, findings };
  }

  // Flag only syntax errors introduced by a branch; pre-existing base parse
  // errors are not merge conflicts.
  const baseDiagnosticMessages = new Set(base.diagnostics.map((d) => d.message));
  const seenSyntaxMessages = new Set<string>(baseDiagnosticMessages);
  for (const diag of local.diagnostics) {
    if (seenSyntaxMessages.has(diag.message)) continue;
    seenSyntaxMessages.add(diag.message);
    findings.push({
      kind: 'syntax_error',
      severity: 'error',
      message: `Local branch syntax error at line ${diag.line}: ${diag.message}`,
      affectedLines: [diag.line],
      uncertain: false,
      confirmed: true,
    });
  }
  for (const diag of remote.diagnostics) {
    if (seenSyntaxMessages.has(diag.message)) continue;
    seenSyntaxMessages.add(diag.message);
    findings.push({
      kind: 'syntax_error',
      severity: 'error',
      message: `Remote branch syntax error at line ${diag.line}: ${diag.message}`,
      affectedLines: [diag.line],
      uncertain: false,
      confirmed: true,
    });
  }

  // Flag only newly introduced unsupported dynamic constructs.
  const baseUnsupported = new Set(base.unsupportedConstructs);
  const allUnsupported = new Set([
    ...local.unsupportedConstructs.filter((msg) => !baseUnsupported.has(msg)),
    ...remote.unsupportedConstructs.filter((msg) => !baseUnsupported.has(msg)),
  ]);
  for (const msg of allUnsupported) {
    findings.push({
      kind: 'uncertain_construct',
      severity: 'warning',
      message: msg,
      affectedLines: [],
      uncertain: true,
      confirmed: false,
    });
  }

  const localChangedByName = new Map(localDiff.changedDeclarations.map((c) => [c.name, c]));
  const remoteChangedByName = new Map(remoteDiff.changedDeclarations.map((c) => [c.name, c]));
  const localSigMap = new Map(localDiff.signatureChanges.map((s) => [s.name, s]));
  const remoteSigMap = new Map(remoteDiff.signatureChanges.map((s) => [s.name, s]));

  // Check concurrent signature changes on the same top-level declaration.
  // Classes are handled per member below so independent method changes do not
  // look like a class-wide signature conflict.
  for (const [name, lSig] of localSigMap) {
    if (lSig.kind === 'class') continue;
    const rSig = remoteSigMap.get(name);
    if (rSig && rSig.kind !== 'class' && lSig.updatedSignature !== rSig.updatedSignature) {
      findings.push({
        kind: 'concurrent_declaration_edit',
        severity: 'error',
        symbolName: name,
        message: `Both local and remote modified the signature of ${lSig.kind} "${name}" differently.`,
        affectedLines: uniqueSortedLines([lSig.startLine, rSig.startLine]),
        uncertain: false,
        confirmed: true,
      });
      errorSymbols.add(name);
    }
  }

  // Check both branches adding a declaration with the same name but different content
  const remoteAddedByName = new Map(remoteDiff.addedDeclarations.map((d) => [d.name, d]));
  for (const lAdd of localDiff.addedDeclarations) {
    const rAdd = remoteAddedByName.get(lAdd.name);
    if (!rAdd) continue;
    if (sameDeclarationContent(lAdd, rAdd)) continue;
    findings.push({
      kind: 'concurrent_declaration_edit',
      severity: 'error',
      symbolName: lAdd.name,
      message: `Both local and remote added a different ${lAdd.kind} declaration named "${lAdd.name}".`,
      affectedLines: uniqueSortedLines([lAdd.startLine, rAdd.startLine]),
      uncertain: false,
      confirmed: true,
    });
    errorSymbols.add(lAdd.name);
  }

  // Check both branches renaming the same symbol to different names. Rename
  // detection itself is heuristic (shape/arity/position matching), so this is
  // reported as a possible semantic risk rather than a confirmed conflict.
  const remoteRenamesByOld = new Map(remoteDiff.renamedSymbols.map((r) => [r.oldName, r]));
  for (const ren of localDiff.renamedSymbols) {
    const rRen = remoteRenamesByOld.get(ren.oldName);
    if (rRen && rRen.newName !== ren.newName) {
      findings.push({
        kind: 'concurrent_declaration_edit',
        severity: 'warning',
        symbolName: ren.oldName,
        message: `Possible heuristic rename collision: local renamed "${ren.oldName}" to "${ren.newName}", while remote appears to rename it to "${rRen.newName}". Review the merged declaration name manually.`,
        affectedLines: uniqueSortedLines([ren.startLine, rRen.startLine]),
        uncertain: true,
        confirmed: false,
      });
    }
  }

  // Check rename in one branch vs caller/declaration modifications in the other.
  // Heuristic rename matches are advisory (possible semantic risk), even when
  // the other branch edited callers or the declaration body.
  const reportRenameRisk = (
    ren: RenamedSymbol,
    renamedBranch: 'local' | 'remote',
    otherBranch: 'local' | 'remote',
    otherAst: ParsedFileAnalysis,
    otherDiff: TwoWaySemanticDiff,
  ) => {
    if (!branchTouchedSymbol(base, otherAst, otherDiff, ren.oldName)) return;
    const otherRefs = referencesForName(otherAst, ren.oldName);
    const baseRefKeys = new Set(
      referencesForName(base, ren.oldName).map((ref) => referenceKey(ref)),
    );
    const touchedRefs = otherRefs.filter(
      (ref) => referenceTouchesChangedCode(ref, otherDiff) || !baseRefKeys.has(referenceKey(ref)),
    );
    const changedDecl = otherDiff.changedDeclarations.find((c) => c.name === ren.oldName);
    const reasonParts: string[] = [];
    if (touchedRefs.length > 0) {
      reasonParts.push(
        `${otherBranch} modified or newly referenced ${touchedRefs.length} call site(s) using "${ren.oldName}"`,
      );
    }
    if (changedDecl) {
      reasonParts.push(`${otherBranch} modified the declaration body`);
    }
    if (reasonParts.length === 0) return;
    findings.push({
      kind: 'rename_vs_caller',
      severity: 'warning',
      symbolName: ren.oldName,
      message: `Possible heuristic rename risk: ${renamedBranch} renamed "${ren.oldName}" to "${ren.newName}", while ${reasonParts.join(' and ')}. Verify that every reference is updated in the merged result.`,
      affectedLines: uniqueSortedLines([
        ren.startLine,
        ...(changedDecl ? [changedDecl.startLine] : []),
        ...touchedRefs.map((c) => c.line),
      ]),
      uncertain: true,
      confirmed: false,
    });
  };

  for (const ren of localDiff.renamedSymbols) {
    reportRenameRisk(ren, 'local', 'remote', remote, remoteDiff);
  }
  for (const ren of remoteDiff.renamedSymbols) {
    reportRenameRisk(ren, 'remote', 'local', local, localDiff);
  }

  // Symbol-level delete vs modify / still-referenced detection
  const localRemovedByName = new Map(localDiff.removedDeclarations.map((d) => [d.name, d]));
  const remoteRemovedByName = new Map(remoteDiff.removedDeclarations.map((d) => [d.name, d]));
  const localRenamedOld = new Set(localDiff.renamedSymbols.map((r) => r.oldName));
  const remoteRenamedOld = new Set(remoteDiff.renamedSymbols.map((r) => r.oldName));

  for (const [name, removed] of localRemovedByName) {
    if (localRenamedOld.has(name) || remoteRemovedByName.has(name)) continue;
    if (!branchTouchedSymbol(base, remote, remoteDiff, name)) continue;
    const rChange = remoteChangedByName.get(name);
    const rRefs = referencesForName(remote, name);
    findings.push({
      kind: 'delete_vs_modify',
      severity: 'error',
      symbolName: name,
      message: rChange
        ? `Local deleted ${removed.kind} "${name}", while remote modified the same symbol.`
        : `Local deleted ${removed.kind} "${name}", while remote newly referenced it.`,
      affectedLines: uniqueSortedLines([
        removed.startLine,
        ...(rChange ? [rChange.startLine] : []),
        ...rRefs.map((r) => r.line),
      ]),
      uncertain: false,
      confirmed: true,
    });
    errorSymbols.add(name);
  }
  for (const [name, removed] of remoteRemovedByName) {
    if (remoteRenamedOld.has(name) || localRemovedByName.has(name)) continue;
    if (!branchTouchedSymbol(base, local, localDiff, name)) continue;
    const lChange = localChangedByName.get(name);
    const lRefs = referencesForName(local, name);
    findings.push({
      kind: 'delete_vs_modify',
      severity: 'error',
      symbolName: name,
      message: lChange
        ? `Remote deleted ${removed.kind} "${name}", while local modified the same symbol.`
        : `Remote deleted ${removed.kind} "${name}", while local newly referenced it.`,
      affectedLines: uniqueSortedLines([
        removed.startLine,
        ...(lChange ? [lChange.startLine] : []),
        ...lRefs.map((r) => r.line),
      ]),
      uncertain: false,
      confirmed: true,
    });
    errorSymbols.add(name);
  }

  const handledClasses = new Set<string>();

  // Non-overlapping edits to the same logical symbol (possible semantic risk)
  const localChangedNames = new Set(localDiff.changedDeclarations.map((c) => c.name));
  for (const rChange of remoteDiff.changedDeclarations) {
    if (!localChangedNames.has(rChange.name)) continue;
    if (errorSymbols.has(rChange.name)) continue;
    if (rChange.kind === 'class') {
      if (handledClasses.has(rChange.name)) continue;
      handledClasses.add(rChange.name);
      const baseDecl = base.declarations.find((d) => d.kind === 'class' && d.name === rChange.name);
      const localDecl = local.declarations.find((d) => d.kind === 'class' && d.name === rChange.name);
      const remoteDecl = remote.declarations.find((d) => d.kind === 'class' && d.name === rChange.name);
      if (!baseDecl?.members || !localDecl?.members || !remoteDecl?.members) continue;

      const baseMembers = memberIndex(baseDecl.members);
      const localMembers = memberIndex(localDecl.members);
      const remoteMembers = memberIndex(remoteDecl.members);

      for (const [key, baseMember] of baseMembers) {
        const lMember = localMembers.get(key);
        const rMember = remoteMembers.get(key);
        const fullName = `${rChange.name}.${baseMember.name}`;
        if (!lMember && rMember) {
          if (!sameMemberSignature(baseMember, rMember)) {
            findings.push({
              kind: 'delete_vs_modify',
              severity: 'error',
              symbolName: fullName,
              message: `Local deleted class member "${fullName}", while remote modified it.`,
              affectedLines: uniqueSortedLines([baseMember.startLine, rMember.startLine]),
              uncertain: false,
              confirmed: true,
            });
            errorSymbols.add(fullName);
          }
          continue;
        }
        if (lMember && !rMember) {
          if (!sameMemberSignature(baseMember, lMember)) {
            findings.push({
              kind: 'delete_vs_modify',
              severity: 'error',
              symbolName: fullName,
              message: `Remote deleted class member "${fullName}", while local modified it.`,
              affectedLines: uniqueSortedLines([lMember.startLine, baseMember.startLine]),
              uncertain: false,
              confirmed: true,
            });
            errorSymbols.add(fullName);
          }
          continue;
        }
        if (!lMember || !rMember) continue;

        const lSigChanged = lMember.signature !== baseMember.signature;
        const rSigChanged = rMember.signature !== baseMember.signature;
        if (lSigChanged && rSigChanged && lMember.signature !== rMember.signature) {
          findings.push({
            kind: 'class_signature_conflict',
            severity: 'error',
            symbolName: fullName,
            message: `Both local and remote modified the signature of class member "${fullName}" differently.`,
            affectedLines: uniqueSortedLines([lMember.startLine, rMember.startLine]),
            uncertain: false,
            confirmed: true,
          });
          errorSymbols.add(fullName);
          continue;
        }

        const lChanged = !sameMemberSignature(baseMember, lMember);
        const rChanged = !sameMemberSignature(baseMember, rMember);
        if (!lChanged || !rChanged || sameMemberSignature(lMember, rMember)) continue;

        const [memberKind] = key.split(':');
        findings.push({
          kind: 'concurrent_symbol_edit',
          severity: 'warning',
          symbolName: fullName,
          message: `Both local and remote modified ${memberKind} "${fullName}". The textual edits may not overlap, but they affect the same class member.`,
          affectedLines: uniqueSortedLines([lMember.startLine, rMember.startLine]),
          uncertain: true,
          confirmed: false,
        });
      }

      for (const [key, lMember] of localMembers) {
        if (baseMembers.has(key)) continue;
        const rMember = remoteMembers.get(key);
        if (!rMember) continue;
        if (sameMemberSignature(lMember, rMember)) continue;
        findings.push({
          kind: 'concurrent_declaration_edit',
          severity: 'error',
          symbolName: `${rChange.name}.${lMember.name}`,
          message: `Both local and remote added different versions of class member "${rChange.name}.${lMember.name}".`,
          affectedLines: uniqueSortedLines([lMember.startLine, rMember.startLine]),
          uncertain: false,
          confirmed: true,
        });
        errorSymbols.add(`${rChange.name}.${lMember.name}`);
      }
      continue;
    }

    const lFinal = local.declarations.find((d) => d.kind === rChange.kind && d.name === rChange.name);
    const rFinal = remote.declarations.find((d) => d.kind === rChange.kind && d.name === rChange.name);
    if (lFinal && rFinal && sameDeclarationContent(lFinal, rFinal)) {
      // Identical concurrent edits converge to the same declaration.
      continue;
    }

    const lChange = localChangedByName.get(rChange.name);
    findings.push({
      kind: 'concurrent_symbol_edit',
      severity: 'warning',
      symbolName: rChange.name,
      message: `Both local and remote modified ${rChange.kind} "${rChange.name}". The textual edits may not overlap, but they affect the same code symbol and may be semantically incompatible.`,
      affectedLines: uniqueSortedLines([
        ...(lChange ? [lChange.startLine] : []),
        rChange.startLine,
      ]),
      uncertain: true,
      confirmed: false,
    });
  }

  // Check signature change in one branch vs call sites changed/added in the
  // other branch. Unchanged call sites from base are already handled or
  // superseded by the changing branch and are not merge conflicts.
  const checkSigVsCaller = (
    sigChanges: SignatureChange[],
    sigBranchAst: ParsedFileAnalysis,
    otherBranchAst: ParsedFileAnalysis,
    sigBranchName: 'local' | 'remote',
    otherDiff: TwoWaySemanticDiff,
  ) => {
    for (const sc of sigChanges) {
      if (sc.kind === 'class') continue;
      const updatedDecl = sigBranchAst.declarations.find(
        (d) => d.kind === sc.kind && d.name === sc.name,
      );
      if (!updatedDecl?.parameters) continue;
      const minArgs = updatedDecl.parameters.filter(
        (p) => !p.optional && !p.hasDefault && !p.rest,
      ).length;
      const hasRest = updatedDecl.parameters.some((p) => p.rest);
      const maxArgs = hasRest ? Infinity : updatedDecl.parameters.length;

      const baseRefs = referencesForName(base, sc.name);
      const baseRefKeys = new Set(baseRefs.map(referenceKey));
      const otherCalls = otherBranchAst.references.filter(
        (r) =>
          !r.isMemberCall &&
          r.name === sc.name &&
          r.isCallExpression &&
          r.argumentCount !== undefined,
      );
      const relevantOtherCalls = otherCalls.filter(
        (ref) =>
          referenceTouchesChangedCode(ref, otherDiff) ||
          !baseRefKeys.has(referenceKey(ref)),
      );
      if (relevantOtherCalls.length === 0) continue;

      const mismatchedCalls = relevantOtherCalls.filter(
        (r) =>
          !r.hasSpreadArgument &&
          r.argumentCount !== undefined &&
          (r.argumentCount < minArgs || r.argumentCount > maxArgs),
      );
      if (mismatchedCalls.length > 0) {
        findings.push({
          kind: 'signature_vs_caller',
          severity: 'error',
          symbolName: sc.name,
          message: `${sigBranchName} changed "${sc.name}" signature to "${sc.updatedSignature}", which is incompatible with ${mismatchedCalls.length} changed call site(s) in the other branch.`,
          affectedLines: uniqueSortedLines([
            sc.startLine,
            ...mismatchedCalls.map((c) => c.line),
          ]),
          uncertain: false,
          confirmed: true,
        });
        errorSymbols.add(sc.name);
        continue;
      }

      findings.push({
        kind: 'signature_vs_caller',
        severity: 'warning',
        symbolName: sc.name,
        message: `${sigBranchName} changed "${sc.name}" signature to "${sc.updatedSignature}", while the other branch concurrently modified ${relevantOtherCalls.length} caller(s). Argument counts are currently compatible, but semantics may have drifted.`,
        affectedLines: uniqueSortedLines([
          sc.startLine,
          ...relevantOtherCalls.map((c) => c.line),
        ]),
        uncertain: true,
        confirmed: false,
      });
    }
  };

  checkSigVsCaller(localDiff.signatureChanges, local, remote, 'local', remoteDiff);
  checkSigVsCaller(remoteDiff.signatureChanges, remote, local, 'remote', localDiff);

  // Validate call sites inside the same branch that changed a signature. A
  // branch can introduce a broken call even when the other branch is unchanged
  // (for example changing arity/parameter type without updating local callers).
  const checkBranchSignatureConsistency = (
    branchName: 'local' | 'remote',
    branchAst: ParsedFileAnalysis,
    branchDiff: TwoWaySemanticDiff,
  ) => {
    for (const sc of branchDiff.signatureChanges) {
      if (sc.kind === 'class') continue;
      if (sc.kind === 'function' && sc.name === '') continue;
      if (errorSymbols.has(sc.name)) continue;
      if (findings.some((f) => f.symbolName === sc.name && f.kind === 'signature_vs_caller')) {
        continue;
      }
      const updatedDecl = branchAst.declarations.find(
        (d) => d.kind === sc.kind && d.name === sc.name && d.parameters !== undefined,
      );
      if (!updatedDecl?.parameters) continue;
      const minArgs = updatedDecl.parameters.filter(
        (p) => !p.optional && !p.hasDefault && !p.rest,
      ).length;
      const hasRest = updatedDecl.parameters.some((p) => p.rest);
      const maxArgs = hasRest ? Infinity : updatedDecl.parameters.length;

      const baseDecl = base.declarations.find(
        (d) => d.kind === sc.kind && d.name === sc.name && d.parameters !== undefined,
      );
      let baseMin = -Infinity;
      let baseMax = Infinity;
      if (baseDecl?.parameters) {
        baseMin = baseDecl.parameters.filter((p) => !p.optional && !p.hasDefault && !p.rest).length;
        baseMax = baseDecl.parameters.some((p) => p.rest)
          ? Infinity
          : baseDecl.parameters.length;
      }

      const calls = branchAst.references.filter(
        (r) =>
          !r.isMemberCall &&
          r.name === sc.name &&
          r.isCallExpression &&
          r.argumentCount !== undefined,
      );
      const isOutside = (count: number, min: number, max: number) =>
        count < min || count > max;

      const newlyIncompatibleCalls = calls.filter((r) => {
        if (r.hasSpreadArgument || r.argumentCount === undefined) return false;
        if (!isOutside(r.argumentCount, minArgs, maxArgs)) return false;
        const wasCompatibleBefore =
          baseDecl?.parameters !== undefined &&
          !isOutside(r.argumentCount, baseMin, baseMax);
        return wasCompatibleBefore;
      });

      if (newlyIncompatibleCalls.length > 0) {
        findings.push({
          kind: 'signature_vs_caller',
          severity: 'error',
          symbolName: sc.name,
          message: `${branchName} changed "${sc.name}" signature to "${sc.updatedSignature}", but ${newlyIncompatibleCalls.length} call site(s) in the same branch were not updated and pass an incompatible number of arguments.`,
          affectedLines: uniqueSortedLines([
            sc.startLine,
            ...newlyIncompatibleCalls.map((c) => c.line),
          ]),
          uncertain: false,
          confirmed: true,
        });
        errorSymbols.add(sc.name);
        continue;
      }

      const arityShapeUnchanged =
        baseDecl?.parameters !== undefined && baseMin === minArgs && baseMax === maxArgs;
      if (arityShapeUnchanged && calls.length > 0) {
        findings.push({
          kind: 'signature_vs_caller',
          severity: 'warning',
          symbolName: sc.name,
          message: `${branchName} changed the type/return signature of "${sc.name}" to "${sc.updatedSignature}" without an arity change, while ${calls.length} existing call site(s) remain. Type compatibility is not verified without full type-checking; review these callers.`,
          affectedLines: uniqueSortedLines([
            sc.startLine,
            ...calls.map((c) => c.line),
          ]),
          uncertain: true,
          confirmed: false,
        });
      }
    }
  };

  checkBranchSignatureConsistency('local', local, localDiff);
  checkBranchSignatureConsistency('remote', remote, remoteDiff);

  // Check concurrent import modifications for the same module specifier
  const localImpChanges = new Map(localDiff.importChanges.map((i) => [i.moduleSpecifier, i]));
  for (const rImp of remoteDiff.importChanges) {
    const lImp = localImpChanges.get(rImp.moduleSpecifier);
    if (!lImp) continue;
    const lSignatures = importSignaturesForSpecifier(local, rImp.moduleSpecifier);
    const rSignatures = importSignaturesForSpecifier(remote, rImp.moduleSpecifier);
    if (JSON.stringify(lSignatures) === JSON.stringify(rSignatures)) {
      // Both branches converged on the exact same import binding(s).
      continue;
    }
    findings.push({
      kind: 'import_export_inconsistency',
      severity: 'warning',
      message: `Both local and remote modified imports from "${rImp.moduleSpecifier}" differently.`,
      affectedLines: uniqueSortedLines([lImp.startLine, rImp.startLine]),
      uncertain: true,
      confirmed: false,
    });
  }

  // Removing an import binding in one branch while the other branch newly uses
  // that binding can produce a merged file with an unresolved identifier.
  const baseBindings = importLocalBindings(base);
  const localBindings = importLocalBindings(local);
  const remoteBindings = importLocalBindings(remote);
  const localBindingUsageChanged = (name: string) =>
    referencesForName(local, name).some((ref) => referenceTouchesChangedCode(ref, localDiff)) ||
    referencesForName(local, name).length > referencesForName(base, name).length;
  const remoteBindingUsageChanged = (name: string) =>
    referencesForName(remote, name).some((ref) => referenceTouchesChangedCode(ref, remoteDiff)) ||
    referencesForName(remote, name).length > referencesForName(base, name).length;

  for (const [localName, specifier] of baseBindings) {
    if (!localBindings.has(localName) && remoteBindings.has(localName) && remoteBindingUsageChanged(localName)) {
      findings.push({
        kind: 'import_export_inconsistency',
        severity: 'error',
        symbolName: localName,
        message: `Local removed the import binding "${localName}" from "${specifier}", while remote newly used it.`,
        affectedLines: uniqueSortedLines(
          referencesForName(remote, localName).map((ref) => ref.line),
        ),
        uncertain: false,
        confirmed: true,
      });
      errorSymbols.add(localName);
    }
    if (!remoteBindings.has(localName) && localBindings.has(localName) && localBindingUsageChanged(localName)) {
      findings.push({
        kind: 'import_export_inconsistency',
        severity: 'error',
        symbolName: localName,
        message: `Remote removed the import binding "${localName}" from "${specifier}", while local newly used it.`,
        affectedLines: uniqueSortedLines(
          referencesForName(local, localName).map((ref) => ref.line),
        ),
        uncertain: false,
        confirmed: true,
      });
      errorSymbols.add(localName);
    }
  }

  // Export removal in one branch vs declaration modification in the other
  const localExportNames = new Set(local.exports.map((e) => e.name));
  const remoteExportNames = new Set(remote.exports.map((e) => e.name));
  for (const name of localDiff.removedExports) {
    if (!remoteExportNames.has(name)) continue;
    const rChange = remoteChangedByName.get(name);
    if (!rChange) continue;
    findings.push({
      kind: 'import_export_inconsistency',
      severity: 'error',
      symbolName: name,
      message: `Local removed export "${name}", while remote modified its declaration.`,
      affectedLines: uniqueSortedLines([rChange.startLine]),
      uncertain: false,
      confirmed: true,
    });
    errorSymbols.add(name);
  }
  for (const name of remoteDiff.removedExports) {
    if (!localExportNames.has(name)) continue;
    const lChange = localChangedByName.get(name);
    if (!lChange) continue;
    findings.push({
      kind: 'import_export_inconsistency',
      severity: 'error',
      symbolName: name,
      message: `Remote removed export "${name}", while local modified its declaration.`,
      affectedLines: uniqueSortedLines([lChange.startLine]),
      uncertain: false,
      confirmed: true,
    });
    errorSymbols.add(name);
  }

  return { localDiff, remoteDiff, findings };
}
