/**
 * check-page.ts — prove the dashboard's inline JavaScript actually parses.
 *
 *   npm run check:page
 *
 * WHY THIS EXISTS
 *
 * The dashboard is one HTML string inside a TypeScript template literal, and a
 * template literal EATS BACKSLASHES. A regex written as /^https:\/\// in the
 * source is served as /^https:///, which is a syntax error that kills the whole
 * script — every tile stays blank, and the page's own error handling never runs
 * because the handler was never defined.
 *
 * Nothing else catches it. tsc validates the template as a string, not as the
 * program inside it, so typecheck and build both pass on a page that is
 * completely dead in a browser. The only symptom is a human opening it.
 *
 * vm.Script COMPILES without running, which is exactly the check wanted here:
 * a syntax error throws, and no browser API is touched.
 */

import { Script } from 'node:vm'
import { PAGE } from '../routes/dashboard.js'

const blocks = [...PAGE.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? '')

if (blocks.length === 0) {
  console.error('\n  No <script> block found in the dashboard page.\n')
  process.exit(1)
}

let failed = false

for (const [index, code] of blocks.entries()) {
  try {
    new Script(code)
    console.log(`  ✓ script block ${index + 1} parses (${code.length} chars)`)
  } catch (err) {
    failed = true
    console.error(`  ✗ script block ${index + 1} FAILED to parse:`)
    console.error(`    ${err instanceof Error ? err.message : String(err)}`)

    // Backslashes are the usual culprit, so point straight at them.
    const suspects = code
      .split('\n')
      .map((line, i) => ({ line, n: i + 1 }))
      .filter((x) => x.line.includes('\\'))
    if (suspects.length > 0) {
      console.error('\n    Lines containing a backslash (template literals eat these):')
      for (const s of suspects.slice(0, 5)) console.error(`      ${s.n}: ${s.line.trim().slice(0, 90)}`)
    }
  }
}

if (failed) {
  console.error('')
  process.exit(1)
}
