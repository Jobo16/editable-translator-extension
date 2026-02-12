# Issue Notes

## 2026-02-12 Table translation layout regression (unresolved)

- Symptom:
  - In Rise/ProseMirror table content, after translation, some rows/columns shift.
  - User reports: second row is normal, first and third rows shift by one cell.
- Observed problematic output:
  - Legacy marker text appears in rendered content: `⁣zhvi_table_vi⁣...`
  - Table structure can become corrupted (extra/empty cell behavior).
- Repro context:
  - HTML structure includes `.rise-table-wrap` with `.block-text__table`.
  - Mixed English + Chinese content inside `th/td > p > span/strong`.
- Current status:
  - Not fixed yet.
  - Requested action: rollback code to latest commit and keep issue recorded.

