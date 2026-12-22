import { DeclarationInfo, ImportInfo, ParsedFileAnalysis } from '../ast/index.js';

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

function importBindingSignature(imp: ImportInfo): string {
  return JSON.stringify({
    namedImports: imp.namedImports,
    defaultImport: imp.defaultImport ?? null,
    namespaceImport: imp.namespaceImport ?? null,
    isTypeOnly: imp.isTypeOnly,
    isSideEffectOnly: imp.isSideEffectOnly,
  });
}

function diffBranchDeclarations(
  base: ParsedFileAnalysis,
  candidate: ParsedFileAnalysis,
  branch: 'local' | 'remote',
): TwoWaySemanticDiff {
  const baseByName = new Map<string, DeclarationInfo>();
  for (const d of base.declarations) baseByName.set(d.name, d);

  const candByName = new Map<string, DeclarationInfo>();
  for (const d of candidate.declarations) candByName.set(d.name, d);

  const addedDeclarations: DeclarationInfo[] = [];
  const removedDeclarations: DeclarationInfo[] = [];
  const changedDeclarations: DeclarationChange[] = [];
  const signatureChanges: SignatureChange[] = [];

  for (const d of candidate.declarations) {
    const prev = baseByName.get(d.name);
    if (!prev) {
      addedDeclarations.push(d);
      continue;
    }

    const signatureChanged = prev.signature !== d.signature;
    const contentChanged = !sameDeclarationContent(prev, d);
    if (signatureChanged || contentChanged) {
      changedDeclarations.push({
        name: d.name,
        kind: d.kind,
        branch,
        startLine: d.startLine,
        endLine: d.endLine,
        signatureChanged,
        contentChanged,
      });
    }
    if (signatureChanged) {
      signatureChanges.push({
        name: d.name,
        kind: d.kind,
        branch,
        baseSignature: prev.signature,
        updatedSignature: d.signature,
        startLine: d.startLine,
        endLine: d.endLine,
      });
    }
  }

  for (const d of base.declarations) {
    if (!candByName.has(d.name)) {
      removedDeclarations.push(d);
    }
  }

  // Heuristic rename detection: removed + added of same kind and overlapping/nearby lines or same arity
  const renamedSymbols: RenamedSymbol[] = [];
  const matchedAdded = new Set<string>();
  for (const rem of removedDeclarations) {
    const match = addedDeclarations.find((add) => {
      if (matchedAdded.has(add.name) || add.kind !== rem.kind) return false;
      const sameArity =
        (rem.parameters?.length ?? -1) === (add.parameters?.length ?? -1);
      const nearPosition = Math.abs(rem.startLine - add.startLine) <= 5;
      return sameArity || nearPosition;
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

  // Import diff
  const importKey = (imp: ImportInfo): string => imp.moduleSpecifier;
  const baseImports = new Map<string, ImportInfo>();
  for (const imp of base.imports) baseImports.set(importKey(imp), imp);
  const candImports = new Map<string, ImportInfo>();
  for (const imp of candidate.imports) candImports.set(importKey(imp), imp);

  const importChanges: ImportChange[] = [];
  for (const [spec, imp] of candImports) {
    const prev = baseImports.get(spec);
    if (!prev) {
      importChanges.push({
        moduleSpecifier: spec,
        changeType: 'added',
        branch,
        startLine: imp.startLine,
        endLine: imp.endLine,
      });
    } else if (importBindingSignature(prev) !== importBindingSignature(imp)) {
      importChanges.push({
        moduleSpecifier: spec,
        changeType: 'modified',
        branch,
        startLine: imp.startLine,
        endLine: imp.endLine,
      });
    }
  }
  for (const [spec, imp] of baseImports) {
    if (!candImports.has(spec)) {
      importChanges.push({
        moduleSpecifier: spec,
        changeType: 'removed',
        branch,
        startLine: imp.startLine,
        endLine: imp.endLine,
      });
    }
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

  // Flag syntax errors in local or remote
  for (const diag of local.diagnostics) {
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
    findings.push({
      kind: 'syntax_error',
      severity: 'error',
      message: `Remote branch syntax error at line ${diag.line}: ${diag.message}`,
      affectedLines: [diag.line],
      uncertain: false,
      confirmed: true,
    });
  }

  // Flag unsupported dynamic constructs
  const allUnsupported = new Set([
    ...local.unsupportedConstructs,
    ...remote.unsupportedConstructs,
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

  const localSigMap = new Map(localDiff.signatureChanges.map((s) => [s.name, s]));
  const remoteSigMap = new Map(remoteDiff.signatureChanges.map((s) => [s.name, s]));

  // Check concurrent signature changes on the same declaration
  for (const [name, lSig] of localSigMap) {
    const rSig = remoteSigMap.get(name);
    if (rSig && lSig.updatedSignature !== rSig.updatedSignature) {
      findings.push({
        kind: lSig.kind === 'class' ? 'class_signature_conflict' : 'concurrent_declaration_edit',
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

  // Check both branches renaming the same symbol to different names
  const remoteRenamesByOld = new Map(remoteDiff.renamedSymbols.map((r) => [r.oldName, r]));
  for (const ren of localDiff.renamedSymbols) {
    const rRen = remoteRenamesByOld.get(ren.oldName);
    if (rRen && rRen.newName !== ren.newName) {
      findings.push({
        kind: 'concurrent_declaration_edit',
        severity: 'error',
        symbolName: ren.oldName,
        message: `Local renamed "${ren.oldName}" to "${ren.newName}", while remote renamed it to "${rRen.newName}".`,
        affectedLines: uniqueSortedLines([ren.startLine, rRen.startLine]),
        uncertain: false,
        confirmed: true,
      });
      errorSymbols.add(ren.oldName);
    }
  }

  // Check rename in one branch vs callers/modifications in the other branch
  for (const ren of localDiff.renamedSymbols) {
    const remoteCallers = remote.references.filter(
      (r) => r.name === ren.oldName && r.line !== ren.startLine,
    );
    const remoteSigChanged = remoteSigMap.has(ren.oldName);
    if (remoteCallers.length > 0 || remoteSigChanged) {
      findings.push({
        kind: 'rename_vs_caller',
        severity: 'error',
        symbolName: ren.oldName,
        message: `Local renamed "${ren.oldName}" to "${ren.newName}", while remote still references or modified "${ren.oldName}".`,
        affectedLines: uniqueSortedLines([ren.startLine, ...remoteCallers.map((c) => c.line)]),
        uncertain: false,
        confirmed: true,
      });
      errorSymbols.add(ren.oldName);
    }
  }
  for (const ren of remoteDiff.renamedSymbols) {
    const localCallers = local.references.filter(
      (r) => r.name === ren.oldName && r.line !== ren.startLine,
    );
    const localSigChanged = localSigMap.has(ren.oldName);
    if (localCallers.length > 0 || localSigChanged) {
      findings.push({
        kind: 'rename_vs_caller',
        severity: 'error',
        symbolName: ren.oldName,
        message: `Remote renamed "${ren.oldName}" to "${ren.newName}", while local still references or modified "${ren.oldName}".`,
        affectedLines: uniqueSortedLines([ren.startLine, ...localCallers.map((c) => c.line)]),
        uncertain: false,
        confirmed: true,
      });
      errorSymbols.add(ren.oldName);
    }
  }

  // Symbol-level delete vs modify / still-referenced detection
  const localRemovedByName = new Map(localDiff.removedDeclarations.map((d) => [d.name, d]));
  const remoteRemovedByName = new Map(remoteDiff.removedDeclarations.map((d) => [d.name, d]));
  const localChangedByName = new Map(localDiff.changedDeclarations.map((c) => [c.name, c]));
  const remoteChangedByName = new Map(remoteDiff.changedDeclarations.map((c) => [c.name, c]));
  const localRenamedOld = new Set(localDiff.renamedSymbols.map((r) => r.oldName));
  const remoteRenamedOld = new Set(remoteDiff.renamedSymbols.map((r) => r.oldName));

  const referencesByName = (ast: ParsedFileAnalysis, name: string) =>
    ast.references.filter((r) => r.name === name);

  for (const [name, removed] of localRemovedByName) {
    if (localRenamedOld.has(name) || remoteRemovedByName.has(name)) continue;
    const rChange = remoteChangedByName.get(name);
    const rRefs = referencesByName(remote, name);
    if (rChange || rRefs.length > 0) {
      findings.push({
        kind: 'delete_vs_modify',
        severity: 'error',
        symbolName: name,
        message: rChange
          ? `Local deleted ${removed.kind} "${name}", while remote modified the same symbol.`
          : `Local deleted ${removed.kind} "${name}", while remote still references it.`,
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
  }
  for (const [name, removed] of remoteRemovedByName) {
    if (remoteRenamedOld.has(name) || localRemovedByName.has(name)) continue;
    const lChange = localChangedByName.get(name);
    const lRefs = referencesByName(local, name);
    if (lChange || lRefs.length > 0) {
      findings.push({
        kind: 'delete_vs_modify',
        severity: 'error',
        symbolName: name,
        message: lChange
          ? `Remote deleted ${removed.kind} "${name}", while local modified the same symbol.`
          : `Remote deleted ${removed.kind} "${name}", while local still references it.`,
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
  }

  // Non-overlapping edits to the same logical symbol (possible semantic risk)
  const localChangedNames = new Set(localDiff.changedDeclarations.map((c) => c.name));
  for (const rChange of remoteDiff.changedDeclarations) {
    if (!localChangedNames.has(rChange.name)) continue;
    if (errorSymbols.has(rChange.name)) continue;
    const lFinal = local.declarations.find((d) => d.name === rChange.name);
    const rFinal = remote.declarations.find((d) => d.name === rChange.name);
    if (lFinal && rFinal && sameDeclarationContent(lFinal, rFinal)) {
      // Identical concurrent edits converge to the same declaration.
      continue;
    }

    // Classes are compared per member so independent method edits are not flagged
    // as same-symbol conflicts.
    if (rChange.kind === 'class' && lFinal?.members && rFinal?.members) {
      const baseDecl = base.declarations.find((d) => d.name === rChange.name);
      const memberKey = (m: { kind: string; name: string }) => `${m.kind}:${m.name}`;
      const baseMembers = new Map((baseDecl?.members ?? []).map((m) => [memberKey(m), m]));
      const localMembers = new Map(lFinal.members.map((m) => [memberKey(m), m]));
      const remoteMembers = new Map(rFinal.members.map((m) => [memberKey(m), m]));

      for (const [key, baseMember] of baseMembers) {
        const lMember = localMembers.get(key);
        const rMember = remoteMembers.get(key);
        const baseHash = baseMember.contentHash ?? baseMember.signature;
        const fullName = `${rChange.name}.${baseMember.name}`;
        if (!lMember && rMember) {
          const rHash = rMember.contentHash ?? rMember.signature;
          if (rHash !== baseHash) {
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
          const lHash = lMember.contentHash ?? lMember.signature;
          if (lHash !== baseHash) {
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
        const lHash = lMember.contentHash ?? lMember.signature;
        const rHash = rMember.contentHash ?? rMember.signature;
        if (lHash === baseHash || rHash === baseHash || lHash === rHash) continue;
        const [memberKind] = key.split(':');
        findings.push({
          kind: 'concurrent_symbol_edit',
          severity: 'warning',
          symbolName: `${rChange.name}.${baseMember.name}`,
          message: `Both local and remote modified ${memberKind} "${rChange.name}.${baseMember.name}". The textual edits may not overlap, but they affect the same class member.`,
          affectedLines: uniqueSortedLines([lMember.startLine, rMember.startLine]),
          uncertain: true,
          confirmed: false,
        });
      }
      for (const [key, lMember] of localMembers) {
        if (baseMembers.has(key)) continue;
        const rMember = remoteMembers.get(key);
        if (!rMember) continue;
        const lHash = lMember.contentHash ?? lMember.signature;
        const rHash = rMember.contentHash ?? rMember.signature;
        if (lHash === rHash) continue;
        findings.push({
          kind: 'concurrent_symbol_edit',
          severity: 'warning',
          symbolName: `${rChange.name}.${lMember.name}`,
          message: `Both local and remote added different versions of "${rChange.name}.${lMember.name}".`,
          affectedLines: uniqueSortedLines([lMember.startLine, rMember.startLine]),
          uncertain: true,
          confirmed: false,
        });
      }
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

  // Check signature change in one branch vs call-site arity or concurrent caller modification in the other
  const checkSigVsCaller = (
    sigChanges: SignatureChange[],
    sigBranchAst: ParsedFileAnalysis,
    otherBranchAst: ParsedFileAnalysis,
    sigBranchName: 'local' | 'remote',
    otherDiff: TwoWaySemanticDiff,
  ) => {
    for (const sc of sigChanges) {
      const updatedDecl = sigBranchAst.declarations.find((d) => d.name === sc.name);
      if (!updatedDecl?.parameters) continue;
      const minArgs = updatedDecl.parameters.filter(
        (p) => !p.optional && !p.hasDefault && !p.rest,
      ).length;
      const hasRest = updatedDecl.parameters.some((p) => p.rest);
      const maxArgs = hasRest ? Infinity : updatedDecl.parameters.length;

      const otherCalls = otherBranchAst.references.filter(
        (r) => r.name === sc.name && r.isCallExpression && r.argumentCount !== undefined,
      );
      const mismatchedCalls = otherCalls.filter(
        (r) =>
          r.argumentCount !== undefined &&
          (r.argumentCount < minArgs || r.argumentCount > maxArgs),
      );
      if (mismatchedCalls.length > 0) {
        findings.push({
          kind: 'signature_vs_caller',
          severity: 'error',
          symbolName: sc.name,
          message: `${sigBranchName} changed "${sc.name}" signature to "${sc.updatedSignature}", which is incompatible with ${mismatchedCalls.length} call site(s) in the other branch.`,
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

      // Arity may still be compatible, but concurrent edits to a caller are a possible semantic risk.
      const otherChangedNames = new Set(otherDiff.changedDeclarations.map((c) => c.name));
      const concurrentCallerEdits = otherCalls.filter(
        (r) => r.enclosingDeclaration && otherChangedNames.has(r.enclosingDeclaration),
      );
      if (concurrentCallerEdits.length > 0) {
        findings.push({
          kind: 'signature_vs_caller',
          severity: 'warning',
          symbolName: sc.name,
          message: `${sigBranchName} changed "${sc.name}" signature to "${sc.updatedSignature}", while the other branch concurrently modified ${concurrentCallerEdits.length} caller(s). Argument counts are currently compatible, but semantics may have drifted.`,
          affectedLines: uniqueSortedLines([
            sc.startLine,
            ...concurrentCallerEdits.map((c) => c.line),
          ]),
          uncertain: true,
          confirmed: false,
        });
      }
    }
  };

  checkSigVsCaller(localDiff.signatureChanges, local, remote, 'local', remoteDiff);
  checkSigVsCaller(remoteDiff.signatureChanges, remote, local, 'remote', localDiff);

  // Check concurrent import modifications for the same module specifier
  const localImpChanges = new Map(localDiff.importChanges.map((i) => [i.moduleSpecifier, i]));
  for (const rImp of remoteDiff.importChanges) {
    const lImp = localImpChanges.get(rImp.moduleSpecifier);
    if (!lImp) continue;
    const lFinal = local.imports.find((i) => i.moduleSpecifier === rImp.moduleSpecifier);
    const rFinal = remote.imports.find((i) => i.moduleSpecifier === rImp.moduleSpecifier);
    if (lFinal && rFinal && importBindingSignature(lFinal) === importBindingSignature(rFinal)) {
      // Both branches converged on the exact same import binding.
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
