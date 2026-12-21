# End-to-End Tests (TRD §11.1 & Execution Plan §9)

Planned Playwright E2E scenarios:
- G1: Offline edit -> browser reload -> exact content restored from `y-indexeddb`
- G2: Two browser contexts editing same file online
- G3: Three browser contexts editing offline, reconnecting `C -> A -> B`
- G5: Conflict panel three-way diff and non-destructive resolution
