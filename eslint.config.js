/**
 * ESLint for the whole monorepo. `pnpm lint` from the root; CI runs it in both
 * Linux jobs.
 *
 * ── Lenient by design ───────────────────────────────────────────────────────
 * This repo had no linter until 2026-12-23, and the owner's instruction was not
 * to spend hours making one happy. So:
 *
 *  - Every violation that existed when this landed is BASELINED in
 *    `eslint-suppressions.json` (ESLint's bulk suppressions), not fixed. Only a
 *    NEW violation fails. The file counts violations per file per rule: once a
 *    file has more than its count for a rule, ESLint reports ALL of that rule's
 *    hits in the file, old ones included. The one that is new is yours.
 *  - Fixing a baselined violation never fails: `pnpm lint` passes
 *    `--pass-on-unpruned-suppressions`, without which ESLint exits 2 on a count
 *    that went DOWN. Run `pnpm lint:prune` to lock the lower count in.
 *  - Moved code: suppressions are keyed by path, so code with a baselined
 *    violation that moves to a new file shows up there as new. Fix it (usually
 *    one line), or carry the suppression over with
 *    `pnpm exec eslint --suppress-all <new-file>`, which rewrites only that
 *    file's entries. The diff to the suppressions file is what review sees.
 *  - A rule is here only if it catches a bug class this repo has actually had,
 *    or protects a convention the code already follows. When unsure, it is out.
 *
 * NO formatting or stylistic rules, ever, and never a tree-wide `--fix`. The
 * code is hand-formatted at about 100 columns and is not prettier-clean at any
 * width. A formatter pass once turned a 10-line change into thousands of
 * reflowed lines.
 *
 * ── The rule set, on one screen ─────────────────────────────────────────────
 * Base: `@eslint/js` recommended + typescript-eslint recommended (the
 * NON-type-checked one). These are correctness rules, and on 2026-12-23 they
 * found about 50 hits across ~1,400 files. Changes to the presets, and the
 * additions, are each commented where they are set below.
 */
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import js from "@eslint/js";
import { defineConfig, includeIgnoreFile } from "eslint/config";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

const root = import.meta.dirname;

/**
 * Forbidden in all server source. A const, because a later block that sets the
 * same rule for some of those files REPLACES the list and has to repeat it.
 *
 * `getChat`/`getProject` already answer null for a missing record, so a bare
 * `.catch(() => null)` on one only hides a FAULT (a locked file, a corrupt
 * record) as "does not exist". 154 sites did, and in a few of them that null
 * released an issue claim or deleted at the wrong retention window. All are
 * converted; packages/server/src/store/read-fault.ts says which read to call.
 * Matches only a handler that ignores its error, so `.catch(log.fallback(…))`
 * and `.catch((err) => …)` stay allowed. The second half is for a `.then()`
 * between the read and the catch, which is how two sites got past the first draft.
 * The second selector covers every other call on the store and the PR catalog,
 * converted the same way: a list read that fails turns a whole sweep into a pass
 * that found nothing, and a write that fails is simply lost.
 */
const LOST_STORE_FAULTS = [
  {
    selector:
      "CallExpression[callee.property.name='catch']" +
      "[arguments.0.type='ArrowFunctionExpression'][arguments.0.params.length=0]" +
      ":matches([callee.object.callee.property.name=/^get(Chat|Project|Settings)$/], " +
      "[callee.object.callee.property.name='then']" +
      "[callee.object.callee.object.callee.property.name=/^get(Chat|Project|Settings)$/])",
    message:
      "This hides a store fault as \"not found\". Use store.chatOrNull / projectOrNull / " +
      "settingsOrNull (they log it), or let it throw if absence decides something.",
  },
  {
    selector:
      "CallExpression[callee.property.name='catch']" +
      "[arguments.0.type='ArrowFunctionExpression'][arguments.0.params.length=0]" +
      ":matches([callee.object.callee.object.name=/^(store|registry|prRegistry)$/], " +
      "[callee.object.callee.object.property.name=/^(store|registry|prRegistry)$/])",
    message:
      "This loses a store or PR-catalog fault. Use readFault(…) for a read, catalogFault(…) for " +
      "the PR catalog or log.swallow(…) for a write, or let it throw if the answer decides something.",
  },
];

/**
 * Forbidden in route files. A route used to turn its own failures into replies,
 * about 195 handlers each in its own way, and what that cost was always the same:
 * a bug answered as a 400 with its raw message and no line in any log, or a zod
 * issue list shown to a person as the error. Now a handler throws and
 * packages/server/src/http/error-path.ts answers, and input goes through
 * http/validate.ts.
 *
 * Allowed on purpose, and why:
 *  - `err.body()` in oauth.ts: RFC 6749 gives an OAuth error its own shape.
 *  - Whatever is written after `reply.hijack()` (NDJSON, the event stream) or to
 *    a WebSocket: the status is already sent, so there is nothing left to throw to.
 */
const HAND_ROLLED_REFUSALS = [
  {
    selector: "CallExpression[callee.property.name='send'] > ObjectExpression > Property[key.name='error']",
    message: "Throw instead: an HttpError(status, sentence), or a class that extends it. The central handler answers it.",
  },
  {
    selector: "CallExpression[callee.property.name=/^(code|status)$/][arguments.0.value>=400]",
    message: "Throw instead: an HttpError(status, sentence), or a class that extends it. The central handler answers it.",
  },
  {
    // A cast to a shape, or Fastify's `Body`/`Querystring` generic, is a claim
    // nobody checked. A cast to Record stays allowed: that is how a query is
    // handed to a parser of its own (parseRegistryQuery).
    selector:
      ":matches(CallExpression[callee.property.name=/^(safeP|p)arse$/], " +
      "TSAsExpression:not([typeAnnotation.typeName.name='Record'])) " +
      "MemberExpression[object.name=/^req(uest)?$/][property.name=/^(body|query)$/], " +
      "TSPropertySignature[key.name=/^(Body|Querystring)$/]",
    message: "Read the request with parseBody / parseQuery / parseParams from http/validate.js: they refuse in a sentence.",
  },
];

/**
 * Every .gitignore in the repo, not only the root one. The provider plugins
 * and example plugins each ignore their own build output (server/, client/)
 * in a .gitignore beside them, and CI's `pnpm build` creates those dirs before
 * Lint runs. Reading only the root file was the first version, and its first
 * CI run linted hello-slot's built client/index.js, which never exists in a
 * checkout that has not run the example builds.
 */
function gitignoreFiles() {
  try {
    const out = execFileSync(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "*.gitignore"],
      { cwd: root, encoding: "utf8" },
    );
    return out.split("\0").filter(Boolean).map((p) => resolve(root, p));
  } catch {
    return [resolve(root, ".gitignore")];
  }
}

export default defineConfig(
  // The .gitignore files already name everything that is not ours to lint:
  // dist/ and other build output, plus the gitignored .claude/ and
  // .worktrees/ that can hold whole nested checkouts. Reusing them means a
  // newly ignored dir is ignored here too. `gitignoreResolution` reads each
  // file's patterns relative to its own directory, as git does.
  includeIgnoreFile(gitignoreFiles(), { gitignoreResolution: true }),

  js.configs.recommended,
  tseslint.configs.recommended,

  {
    languageOptions: { globals: globals.node },
    rules: {
      // On, but with the repo's own convention: a leading `_` means "unused on
      // purpose", whether it is a placeholder argument or a key dropped from a
      // rest spread (`const { _hidden, ...rest }`). About 80 of the 87 hits
      // were exactly that. What is left is real dead code, the thing the
      // periodic dead-code sweeps keep finding by hand.
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
          destructuredArrayIgnorePattern: "^_",
          ignoreRestSiblings: true,
        },
      ],
      // Not in the presets. The code already follows it (13 misses in ~280k
      // lines, and two deliberate disables), and a `let` that is never
      // reassigned makes the next reader hunt for the reassignment.
      "prefer-const": "error",
      // New in ESLint 10's recommended set. It demands `{ cause }` on every
      // error rethrown from a catch. This repo folds the cause's message into
      // the new one instead (21 sites), and nothing has been lost that way.
      "preserve-caught-error": "off",
      // Readability only ("spaces are hard to count"). Every hit was an
      // ASCII-art matcher in the boot-mark tests, where the spaces ARE the
      // picture.
      "no-regex-spaces": "off",
    },
  },

  {
    files: ["packages/client/**", "examples/plugins/hello-slot/src/**"],
    languageOptions: { globals: globals.browser },
  },
  {
    files: ["packages/client/public/sw.js"],
    languageOptions: { globals: globals.serviceworker },
  },

  // A stray unhandled rejection killed the server twice on 2026-08-07, with no
  // record left anywhere. See the header of packages/server/src/crash-log.ts.
  // The crash net now catches the rejection, but it cannot tell you where the
  // promise was dropped. These two rules can, at the line that drops it.
  // `void promise()` stays allowed: it is the codebase's explicit "fire and
  // forget, I know", and it is greppable.
  //
  // Type-aware, so it costs a TypeScript program per package. Scoped to code
  // that runs in the server process: the server, the provider plugins it
  // loads, and the CLI, whose `core` the server imports. A dropped promise in
  // the browser does not take anything down. CI lints after `pnpm build`
  // because shared/cli types resolve from dist/.
  {
    files: [
      "packages/server/src/**/*.ts",
      "packages/plugins/*/src/**/*.ts",
      "packages/cli/src/**/*.ts",
    ],
    // The CLI's tsconfig leaves its tests out, so the project service has no
    // program to put them in.
    ignores: ["packages/cli/src/**/*.test.ts"],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: root },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
    },
  },

  // The client has ~270 useEffect calls and nothing was checking their
  // dependency arrays. The 20 `react-hooks/*` disables already in the code show
  // these were always meant to be on. Only these two: v7's recommended preset
  // also pulls in the React Compiler rules, which this code was not written
  // for.
  {
    files: [
      "packages/client/src/**/*.{ts,tsx}",
      "packages/plugin-sdk/src/**/*.{ts,tsx}",
      "examples/plugins/*/src/**/*.{ts,tsx}",
    ],
    plugins: { "react-hooks": reactHooks },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "error",
    },
  },

  // Under the installed launcher the server's stdout/stderr are pipes with no
  // reader. A console write there once threw EPIPE inside the crash handler
  // and looped 391k times (crash-log.ts again). The 24 `no-console` disables
  // already in the server show the intent. The client already follows the
  // same convention (10 console calls in ~650 files), so new ones should be a
  // visible choice there too. Scripts and tools are CLIs, where the console IS
  // the interface, so they are not covered.
  {
    files: ["packages/server/src/**", "packages/client/src/**"],
    rules: { "no-console": "error" },
  },

  {
    files: ["packages/server/src/**/*.ts"],
    ignores: ["**/*.test.ts"],
    rules: { "no-restricted-syntax": ["error", ...LOST_STORE_FAULTS] },
  },
  {
    files: ["packages/server/src/routes/**/*.ts"],
    ignores: ["**/*.test.ts"],
    rules: { "no-restricted-syntax": ["error", ...LOST_STORE_FAULTS, ...HAND_ROLLED_REFUSALS] },
  },

  // Windows holds a folder for a moment after the test is done with it, and a
  // clean-up that throws fails a test that passed. 200 of them tried only once.
  {
    files: ["packages/server/src/**/*.test.ts", "packages/cli/src/**/*.test.ts", "packages/plugins/*/src/**/*.test.ts"],
    rules: {
      "no-restricted-syntax": ["error", {
        selector: "CallExpression[callee.name=/^rm(Sync)?$/] > ObjectExpression > Property[key.name='recursive']",
        message: "Use removeTemp from packages/server/src/temp.testkit.ts: it waits for Windows to let go of the folder.",
      }],
    },
  },
);
