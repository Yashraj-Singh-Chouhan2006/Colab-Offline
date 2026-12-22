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
}

export interface TwoWaySemanticDiff {
  addedDeclarations: DeclarationInfo[];
  removedDeclarations: DeclarationInfo[];
  renamedSymbols: RenamedSymbol[];
  signatureChanges: SignatureChange[];
  importChanges: ImportChange[];
  removedExports: string[];
  addedExports: string[];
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
  const signatureChanges: SignatureChange[] = [];

  for (const d of candidate.declarations) {
    const prev = baseByName.get(d.name);
    if (!prev) {
      addedDeclarations.push(d);
    } else if (prev.signature !== d.signature) {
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
    } else if (
      JSON.stringify(prev.namedImports) !== JSON.stringify(imp.namedImports) ||
      prev.defaultImport !== imp.defaultImport ||
      prev.namespaceImport !== imp.namespaceImport
    ) {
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
    renamedSymbols,
    signatureChanges,
    importChanges,
    removedExports,
    addedExports,
  };
}

/**
 * Compares base, local, and remote AST analyses for a single file to detect
 * intra-file semantic conflicts, signature/caller mismatches, rename conflicts, and syntax errors.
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

  if (!base.supported || !local.supported || !remote.supported) {
    findings.push({
      kind: 'uncertain_construct',
      severity: 'info',
      message: `Semantic analysis is not supported for language "${base.language}" (${base.filePath}); relying on text-level diff.`,
      affectedLines: [],
      uncertain: true,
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
    });
  }
  for (const diag of remote.diagnostics) {
    findings.push({
      kind: 'syntax_error',
      severity: 'error',
      message: `Remote branch syntax error at line ${diag.line}: ${diag.message}`,
      affectedLines: [diag.line],
      uncertain: false,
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
    });
  }

  // Check concurrent signature changes on the same declaration
  const localSigMap = new Map(localDiff.signatureChanges.map((s) => [s.name, s]));
  const remoteSigMap = new Map(remoteDiff.signatureChanges.map((s) => [s.name, s]));

  for (const [name, lSig] of localSigMap) {
    const rSig = remoteSigMap.get(name);
    if (rSig && lSig.updatedSignature !== rSig.updatedSignature) {
      findings.push({
        kind: lSig.kind === 'class' ? 'class_signature_conflict' : 'concurrent_declaration_edit',
        severity: 'error',
        symbolName: name,
        message: `Both local and remote modified the signature of ${lSig.kind} "${name}" differently.`,
        affectedLines: [lSig.startLine, rSig.startLine],
        uncertain: false,
      });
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
        affectedLines: [ren.startLine, ...remoteCallers.map((c) => c.line)],
        uncertain: false,
      });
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
        affectedLines: [ren.startLine, ...localCallers.map((c) => c.line)],
        uncertain: false,
      });
    }
  }

  // Check signature change in one branch vs call-site arity in the other branch
  const checkSigVsCaller = (
    sigChanges: SignatureChange[],
    sigBranchAst: ParsedFileAnalysis,
    otherBranchAst: ParsedFileAnalysis,
    sigBranchName: 'local' | 'remote',
  ) => {
    for (const sc of sigChanges) {
      const updatedDecl = sigBranchAst.declarations.find((d) => d.name === sc.name);
      if (!updatedDecl?.parameters) continue;
      const minArgs = updatedDecl.parameters.filter(
        (p) => !p.optional && !p.hasDefault && !p.rest,
      ).length;
      const hasRest = updatedDecl.parameters.some((p) => p.rest);
      const maxArgs = hasRest ? Infinity : updatedDecl.parameters.length;

      const mismatchedCalls = otherBranchAst.references.filter(
        (r) =>
          r.name === sc.name &&
          r.isCallExpression &&
          r.argumentCount !== undefined &&
          (r.argumentCount < minArgs || r.argumentCount > maxArgs),
      );
      if (mismatchedCalls.length > 0) {
        findings.push({
          kind: 'signature_vs_caller',
          severity: 'error',
          symbolName: sc.name,
          message: `${sigBranchName} changed "${sc.name}" signature to "${sc.updatedSignature}", which is incompatible with ${mismatchedCalls.length} call site(s) in the other branch.`,
          affectedLines: [sc.startLine, ...mismatchedCalls.map((c) => c.line)],
          uncertain: false,
        });
      }
    }
  };

  checkSigVsCaller(localDiff.signatureChanges, local, remote, 'local');
  checkSigVsCaller(remoteDiff.signatureChanges, remote, local, 'remote');

  // Check concurrent import modifications for the same module specifier
  const localImpMap = new Map(localDiff.importChanges.map((i) => [i.moduleSpecifier, i]));
  for (const rImp of remoteDiff.importChanges) {
    const lImp = localImpMap.get(rImp.moduleSpecifier);
    if (lImp) {
      findings.push({
        kind: 'import_export_inconsistency',
        severity: 'warning',
        message: `Both local and remote modified imports from "${rImp.moduleSpecifier}".`,
        affectedLines: [lImp.startLine, rImp.startLine],
        uncertain: false,
      });
    }
  }

  return { localDiff, remoteDiff, findings };
}
