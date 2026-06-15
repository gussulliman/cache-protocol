# cache. pre-commit hook (installed to .husky/pre-commit by `npm run prepare`).
#
# Typecheck the TypeScript workspace(s) touched by the staged change, so a
# commit that breaks types fails locally instead of in CI. Prettier is
# intentionally skipped: there is no repo-wide Prettier config yet (add one and
# wire it here when it exists).
#
# Contracts (Solidity) are not typechecked here - `forge build` needs the
# git-ignored lib/ present and is heavy for a pre-commit; CI covers it.
#
# Source of truth lives at tools/git-hooks/pre-commit.sh and is copied into
# .husky/pre-commit by the root package.json `prepare` script, so the hook is
# version-controlled without committing into the (tool-managed) .husky dir.

staged=$(git diff --cached --name-only --diff-filter=ACM)
fail=0

# scripts/ - clean `tsc --noEmit`.
if echo "$staged" | grep -q '^scripts/'; then
  if [ -d scripts/node_modules ]; then
    echo "husky: typechecking scripts/ ..."
    if ! (cd scripts && npm run --silent typecheck); then
      echo "husky: scripts/ typecheck FAILED - fix types before committing."
      fail=1
    fi
  else
    echo "husky: scripts/node_modules missing - run 'npm ci' in scripts/. Skipping."
  fi
fi

# web/ - `tsc --noEmit`, only when Next has generated .next/types
# (a fresh clone won't have it yet; CI's full `next build` is the backstop).
if echo "$staged" | grep -q '^web/'; then
  if [ -f web/.next/types/routes.d.ts ] && [ -d web/node_modules ]; then
    echo "husky: typechecking web/ ..."
    if ! (cd web && npm run --silent typecheck); then
      echo "husky: web/ typecheck FAILED - fix types before committing."
      fail=1
    fi
  else
    echo "husky: web/ typecheck skipped (no .next/types yet or deps missing)."
  fi
fi

exit $fail
